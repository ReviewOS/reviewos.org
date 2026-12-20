import type { EmailTemplateReference } from '@stacksjs/email'
import { Job } from '@stacksjs/queue'
import type { Schedule } from '../Actions/Notification/delivery'
import { localTimeIn, parseDays, parseEventList } from '../Actions/Notification/clock'
import { deliveryDecision } from '../Actions/Notification/delivery'
import { readableCache } from '../Actions/Notification/readable'
import { batchNotifications } from '../Actions/Notification/recipients'
import { dbTimestamp, portable } from '../Actions/Support/sql'
import { db } from '@stacksjs/database'
import { singleLine } from '../Actions/Support/singleLine'

/**
 * Send what was held, as one message per thread.
 *
 * `SendNotificationJob` writes a `pending` row and stops whenever the answer is
 * "not now": the recipient asked for a digest, or their window is shut, or they
 * are on do-not-disturb. This is the half that eventually sends it. Without it,
 * `digest` and quiet hours would both be a polite way of dropping mail, which
 * is worse than either setting not existing - somebody who chose "digest" would
 * be silently unreachable and have no way to tell.
 *
 * **Held, never dropped.** That is the promise `delivery.ts` makes, and this is
 * where it is kept.
 *
 * Runs on a schedule rather than being armed per notification. A timer per
 * held message is a timer that has to survive a restart, and a sweep that reads
 * what is actually pending cannot lose one: a process that dies mid-digest
 * leaves rows still marked pending, and the next sweep picks them up.
 *
 * **One message per thread, not one per notification.** Ten comments on one
 * pull request are one email. The window is per person and per subject, because
 * collapsing across subjects loses the thing the reader needed to know. That
 * grouping is `batchNotifications`, tested as a pure function.
 */
/**
 * How long a digest keeps being retried before it is given up on.
 *
 * A held row that fails to send stays `pending`, which is the promise this job
 * exists to keep: a failed digest that marked its rows sent would lose every
 * notification in it. But *forever* is a different thing, and forever is what
 * it was.
 *
 * The sweep reads the oldest rows first and stops at two thousand. So an
 * address that can never be delivered to - a mailbox that no longer exists, a
 * domain that stopped resolving - accumulates rows that are retried on every
 * single sweep, get slower every day, and once there are two thousand of them
 * take the whole limit and no new notification is ever sent again. Head-of-line
 * blocking, by mail nobody can receive, on a queue whose entire job is not
 * losing anything.
 *
 * Three days, because it has to be longer than any interruption a working mail
 * server can plausibly have and shorter than the point where a "here is what
 * happened" summary is worth reading.
 */
const GIVE_UP_AFTER_MS = 3 * 24 * 60 * 60 * 1000

/**
 * What a row's `error` says once a send has been tried and failed.
 *
 * `SendNotificationJob` writes `held for the digest`, which means *not tried
 * yet*. Overwriting it on the first failure is what makes the difference
 * legible, and the difference matters: giving up needs evidence of a previous
 * attempt, not merely an old row. Somebody on do-not-disturb for a fortnight
 * has rows older than the cutoff that have never been tried once, and retiring
 * those on their first failure would punish them for going on holiday.
 */
const TRIED_AND_FAILED = 'the digest could not be sent'

/**
 * How long a sweep's claim on its rows lasts.
 *
 * Rows are claimed before they are sent, so two sweeps that overlap - a slow
 * one still mailing when the scheduler starts the next - cannot both pick up
 * the same rows and send everyone their digest twice. The claim is a token in
 * `metadata` plus the time in `updated_at`, rather than a `sending` status,
 * because the status column is an enum in both engines and a value it does not
 * have would fail every sweep until a migration ran. A sweep that dies mid-run
 * leaves its claim behind, and after this long the next sweep takes it over:
 * held rather than dropped applies to a crashed worker too.
 */
const CLAIM_LEASE_MS = 15 * 60 * 1000

/** The prefix of a claim token, so a claim is recognisable in the table. */
const CLAIM_PREFIX = 'digest-claim:'

export default new Job({
  name: 'SendDigestJob',
  description: 'Send held notifications, grouped by thread',
  queue: 'notifications',
  tries: 2,
  backoff: 120,

  async handle(payload: { windowMinutes?: number } = {}) {
    // The gap that closes a batch. Long enough that a burst is one message,
    // short enough that a conversation running all afternoon does not become
    // one enormous message at the end of the day.
    const windowMs = Math.max(1, Number(payload?.windowMinutes ?? 30)) * 60_000
    const now = Date.now()

    /*
     * Email with nowhere to go, settled before anything is read.
     *
     * These used to be counted as failed and skipped over without being
     * touched, so they stayed pending, were read first on every sweep because
     * they were oldest, and - with the two thousand row limit below - would in
     * time fill the whole read and stop every other digest on the instance.
     * An empty address is not going to fill itself in; `skipped` with the
     * reason is the honest record.
     */
    let retired = 0

    try {
      const unaddressable = await db
        .updateTable('notification_deliveries')
        .set({ status: 'skipped', error: 'no address on file', updated_at: dbTimestamp() })
        .where('status', '=', 'pending')
        .where('channel', '=', 'email')
        .where('recipient', '=', '')
        .executeTakeFirst()

      retired = Number((unaddressable as any)?.numUpdatedRows ?? 0)
    }
    catch (error) {
      // Not worth the sweep. The rows stay pending and the next one retries.
      console.error('[digest] could not settle unaddressable rows:', error)
    }

    /*
     * Whose window is open, decided before any row is read.
     *
     * The read below used to take the oldest two thousand pending rows and
     * only then ask whose window was open. Rows held for somebody in quiet
     * hours are the oldest by construction - they are waiting - so a few
     * people with a long quiet window and a busy week filled the whole read,
     * every sweep, and nobody else's digest went out until their morning.
     * The people with something waiting are one small grouped read; the rows
     * are then read for the open ones only.
     */
    const waiting: any[] = await db
      .selectFrom('notification_deliveries')
      .select(['user_id', db.fn.count('id').as('waiting_rows'), db.fn.min('created_at').as('oldest')])
      .where('status', '=', 'pending')
      .where('channel', 'in', ['email', 'push'])
      .groupBy('user_id')
      .execute()

    if (waiting.length === 0)
      return { ok: true, sent: 0, held: 0, skipped: retired }

    const open = await openWindows(waiting.map(row => Number(row.user_id)), now)
    // Longest-waiting first, and no more people than one bounded read can
    // name: the rest are next sweep's, a minute later.
    const openIds = waiting
      .filter(row => open.get(Number(row.user_id)))
      .sort((left, right) => String(left.oldest ?? '').localeCompare(String(right.oldest ?? '')))
      .slice(0, 2000)
      .map(row => Number(row.user_id))
    const shut = waiting.reduce((sum, row) => sum + (open.get(Number(row.user_id)) ? 0 : Number(row.waiting_rows ?? 0)), 0)

    if (openIds.length === 0)
      return { ok: true, sent: 0, held: shut, skipped: retired }

    const pending = await db
      .selectFrom('notification_deliveries')
      .select(['id', 'user_id', 'channel', 'recipient', 'subject', 'body', 'created_at', 'error', 'metadata', 'updated_at'])
      .where('status', '=', 'pending')
      .where('user_id', 'in', openIds)
      /*
       * Email and push. Push used to be left out on the grounds that a digest
       * push is an interruption about a list - but `SendNotificationJob` holds
       * push rows exactly as it holds email ones, for quiet hours as well as for
       * a digest preference, and nothing else ever read them. Leaving them out
       * did not avoid a list-shaped push, it dropped every held push silently.
       * One push per thread, collapsed by its link, is what a held push becomes.
       */
      .where('channel', 'in', ['email', 'push'])
      .orderBy('created_at', 'asc')
      .limit(2000)
      .execute()

    // A row another sweep is holding is not this sweep's to send, nor to count
    // as held: it is mid-flight. Every row read belongs to somebody whose
    // window is open, so whatever is unclaimed is ready.
    const ready = pending.filter(row => !liveClaim(row, now))

    if (ready.length === 0)
      return { ok: true, sent: 0, held: shut, skipped: retired }

    const token = `${CLAIM_PREFIX}${crypto.randomUUID()}`
    const claimed = await claim(ready.map(row => Number(row.id)), token, now)

    /*
     * Decided now, not when the event happened.
     *
     * A held row carries the address the account had and a recipient who
     * could read the repository, both as of the event - hours ago. The
     * address is read again, so a changed email does not keep going to the
     * old inbox, and read access is asked again, so somebody removed from a
     * private repository in the meantime is not mailed its titles.
     */
    const readable = readableCache()

    let sent = 0
    let failed = 0
    let abandoned = 0
    let skipped = retired

    try {
      // Inside the try, so a failed read releases the claims below.
      const addresses = await currentAddresses([...new Set(claimed.map(row => Number(row.user_id)))])

      // Grouped per channel as well as per person and thread, so a held push
      // and a held email about the same pull request are two deliveries on the
      // two channels they were held for.
      for (const channel of ['email', 'push'] as const) {
        const own = claimed.filter(row => String(row.channel) === channel)

        const batches = batchNotifications(
          own.map(row => ({
            userId: Number(row.user_id),
            event: String(row.subject ?? ''),
            // The link is the thread. Grouping by it means two notifications that
            // send the reader to the same screen are one trip, which is the same
            // rule the inbox collapses by.
            subjectKey: String(row.body ?? ''),
            at: Date.parse(String(row.created_at ?? '')) || now,
          })),
          windowMs,
        )

        for (const batch of batches) {
          const rows = own.filter(row =>
            Number(row.user_id) === batch.userId
            && String(row.body ?? '') === batch.subjectKey
            && withinBatch(row, batch, now))

          if (rows.length === 0)
            continue

          const ids = rows.map(row => Number(row.id))
          const titles = rows.map(row => String(row.subject ?? ''))

          const mayRead = await readable(batch.userId, batch.subjectKey)

          // Could not tell. Left for the next sweep, unsettled.
          if (mayRead === null)
            continue

          if (!mayRead) {
            await settle(ids, token, { status: 'skipped', error: 'the recipient can no longer read this' })
            skipped += rows.length
            continue
          }

          const outcome = channel === 'email'
            ? await deliverEmail(addresses.get(batch.userId) ?? '', batch.subjectKey, titles)
            : await deliverPush(batch.userId, batch.subjectKey, titles)

          if (outcome.ok) {
            await settle(ids, token, { status: 'sent', sent_at: dbTimestamp() })
            sent += 1
            continue
          }

          // Permanently not going to happen - no address, no push keys on this
          // instance, no browser subscribed. Retrying would reach the same answer
          // on every sweep, ahead of everything newer.
          if (outcome.permanent) {
            await settle(ids, token, { status: 'skipped', error: outcome.error })
            skipped += rows.length
            continue
          }

          failed += 1

          const tried = rows.every(row => String(row.error ?? '') === TRIED_AND_FAILED)
          const oldest = Math.min(...rows.map(row => Date.parse(String(row.created_at ?? '')) || now))

          /*
           * Tried before, and old enough that it is not going to work.
           *
           * Marked `failed` rather than left pending, because pending means "the
           * next sweep will try this" and the next sweep will fail too - forever,
           * for every sweep, ahead of everything newer. The row and its reason
           * stay in the table; what stops is the retrying.
           */
          if (tried && now - oldest > GIVE_UP_AFTER_MS) {
            await settle(ids, token, { status: 'failed', error: `${TRIED_AND_FAILED}, and it is too old to keep trying` })
            abandoned += rows.length
            continue
          }

          /*
           * Otherwise left pending on purpose, with the attempt recorded. A
           * failed digest that marked its rows sent would lose every notification
           * in it, and the whole point of holding rather than dropping is that
           * nothing is lost. The `error` is what makes the *next* sweep able to
           * tell a row that has been failing from one that has never been tried.
           */
          await settle(ids, token, { error: TRIED_AND_FAILED })
        }
      }
    }
    finally {
      // Whatever this sweep claimed and did not settle goes back, so the next
      // sweep does not have to wait out the lease for rows nobody is sending.
      await release(token)
    }

    return { ok: true, sent, failed, abandoned, skipped, held: shut }
  },
})

/** Whether a row is claimed by a sweep whose lease has not run out. */
export function liveClaim(row: { metadata?: unknown, updated_at?: unknown }, nowMs: number): boolean {
  const metadata = String(row.metadata ?? '')

  if (!metadata.startsWith(CLAIM_PREFIX))
    return false

  const touched = Date.parse(String(row.updated_at ?? ''))

  // No time on a claim is treated as live rather than stale: taking over a
  // claim that is still being sent is the double send this exists to stop.
  return Number.isNaN(touched) || nowMs - touched < CLAIM_LEASE_MS
}

/**
 * Take the rows, atomically, and answer with the ones this sweep now holds.
 *
 * One conditional `UPDATE`: a row is taken only if it is still pending and
 * nobody holds a live claim on it, so of two overlapping sweeps exactly one
 * gets each row. Then the rows are read back *by token*, never by the ids
 * asked for - the ids include whatever the other sweep won.
 *
 * Raw SQL because the claim needs an `OR`, and the query builder drops
 * expression callbacks silently - the defect `Repo/counters.ts` describes.
 */
async function claim(ids: readonly number[], token: string, nowMs: number): Promise<any[]> {
  const claimed: any[] = []

  for (let index = 0; index < ids.length; index += 500) {
    const chunk = ids.slice(index, index + 500)
    const placeholders = chunk.map((_, offset) => `$${offset + 4}`).join(', ')

    await db.unsafe(
      portable(`UPDATE "notification_deliveries" SET "metadata" = $1, "updated_at" = $2
        WHERE "status" = 'pending'
          AND ("metadata" IS NULL OR "metadata" NOT LIKE '${CLAIM_PREFIX}%' OR "updated_at" IS NULL OR "updated_at" < $3)
          AND "id" IN (${placeholders})`),
      [token, dbTimestamp(new Date(nowMs)), dbTimestamp(new Date(nowMs - CLAIM_LEASE_MS)), ...chunk],
    ).execute()
  }

  claimed.push(...await db
    .selectFrom('notification_deliveries')
    .select(['id', 'user_id', 'channel', 'recipient', 'subject', 'body', 'created_at', 'error'])
    .where('metadata', '=', token)
    .where('status', '=', 'pending')
    .execute())

  return claimed
}

/** Write an outcome onto rows this sweep holds, and let go of them. */
async function settle(ids: readonly number[], token: string, values: Record<string, unknown>): Promise<void> {
  await db
    .updateTable('notification_deliveries')
    .set({ ...values, metadata: null, updated_at: dbTimestamp() })
    .where('id', 'in', [...ids])
    .where('metadata', '=', token)
    .execute()
}

/**
 * Each recipient's address as it is now, or nothing for one who has none.
 *
 * Throws on a failed read, which the sweep's `finally` turns into releasing
 * every claim: mailing the stale address because the current one could not
 * be read is the bug this exists to fix.
 */
async function currentAddresses(userIds: readonly number[]): Promise<Map<number, string>> {
  const addresses = new Map<number, string>()

  for (let index = 0; index < userIds.length; index += 500) {
    const rows: any[] = await db
      .selectFrom('users')
      .select(['id', 'email'])
      .where('id', 'in', userIds.slice(index, index + 500))
      .execute()

    for (const row of rows)
      addresses.set(Number(row.id), String(row.email ?? ''))
  }

  return addresses
}

/** Let go of anything this sweep still holds. Never throws. */
async function release(token: string): Promise<void> {
  try {
    await db
      .updateTable('notification_deliveries')
      .set({ metadata: null })
      .where('metadata', '=', token)
      .execute()
  }
  catch (error) {
    // The lease expires on its own; this only saves the next sweep the wait.
    console.error('[digest] could not release its claim:', error)
  }
}

/**
 * Whose delivery window is open now, for everybody at once.
 *
 * The same answer `deliveryFor` gives for a digest - no subjects, so no mutes;
 * the digest is not one of the named events, so nothing breaks through - read
 * for every recipient in one query instead of one query per recipient. A
 * missing schedule row means unconstrained, exactly as it does there.
 *
 * A recipient whose settings cannot be read is left held rather than mailed.
 * The next sweep tries again; the alternative is sending at an hour they asked
 * to be left alone because a query failed.
 */
async function openWindows(userIds: readonly number[], nowMs: number): Promise<Map<number, boolean>> {
  const open = new Map<number, boolean>()
  const rows = new Map<number, any>()

  try {
    for (let index = 0; index < userIds.length; index += 500) {
      const found = await db
        .selectFrom('notification_schedules')
        .select(['user_id', 'days', 'starts_at', 'ends_at', 'timezone', 'breaks_through', 'do_not_disturb_until'])
        .where('user_id', 'in', userIds.slice(index, index + 500))
        .execute()

      for (const row of found)
        rows.set(Number(row.user_id), row)
    }
  }
  catch {
    for (const userId of userIds)
      open.set(userId, false)

    return open
  }

  for (const userId of userIds)
    open.set(userId, windowOpen(rows.get(userId) ?? null, nowMs))

  return open
}

/** One recipient's schedule row, asked whether a digest may go out now. */
export function windowOpen(row: Record<string, unknown> | null, nowMs: number): boolean {
  try {
    const schedule: Schedule | null = row
      ? { days: parseDays(String(row.days ?? '')), startsAt: Number(row.starts_at ?? 0), endsAt: Number(row.ends_at ?? 0) }
      : null

    const dnd = row?.do_not_disturb_until ? Date.parse(String(row.do_not_disturb_until)) : null

    return deliveryDecision({
      channel: 'email',
      now: localTimeIn(String(row?.timezone ?? 'UTC'), nowMs),
      schedule,
      muted: false,
      doNotDisturbUntilMs: dnd === null || Number.isNaN(dnd) ? null : dnd,
      breaksThrough: parseEventList(String(row?.breaks_through ?? '')).includes('digest'),
    }).decision === 'send'
  }
  catch {
    return false
  }
}

/**
 * The HTML half, or an empty string.
 *
 * Never throws. A template that will not render must not cost somebody the
 * digest: the text part is complete on its own, so a failure here means a
 * plainer email rather than a batch left pending forever.
 */
async function render(name: EmailTemplateReference, variables: Record<string, any>): Promise<string> {
  try {
    const { template } = await import('@stacksjs/email')
    const { html } = await template(name, { variables: variables as any })

    return String(html ?? '')
  }
  catch (error) {
    console.error(`[digest] could not render ${name}:`, error)

    return ''
  }
}

/** Whether a row falls inside the batch's own span. */
function withinBatch(row: any, batch: { from: number, to: number }, fallback: number): boolean {
  const at = Date.parse(String(row.created_at ?? '')) || fallback

  return at >= batch.from && at <= batch.to
}

/** What one delivery attempt came to. `permanent` means retrying cannot change it. */
interface Attempt {
  ok: boolean
  permanent?: boolean
  error?: string
}

/** The headline for a batch: the first title, and how many more. */
function headline(titles: readonly string[]): string {
  // Flattened here because this becomes an email `Subject:` header and a push
  // title, and a title stored before titles were kept to one line can still
  // carry a break - which in a header starts a new one.
  const first = singleLine(titles[0]) || 'Notifications'

  return titles.length > 1 ? `${first} (and ${titles.length - 1} more)` : first
}

/**
 * One digest, as plain text.
 *
 * The subject says how many and about what, because a subject line reading
 * "Notifications" is one nobody opens and one every filter treats the same.
 */
async function deliverEmail(address: string, url: string, titles: readonly string[]): Promise<Attempt> {
  // Settled before the sweep reads anything, so this is a row written while
  // the sweep ran. Same answer either way.
  if (!address)
    return { ok: false, permanent: true, error: 'no address on file' }

  const subject = headline(titles)

  try {
    const { mail } = await import('@stacksjs/email')

    // `mail.send` *resolves* with `{ success: false }` on a refused connection
    // rather than throwing. Awaiting it and assuming success is how a digest
    // marks its rows sent after sending nothing, which loses every notification
    // in the batch - the exact opposite of holding rather than dropping.
    // Both halves, always. The text part is what a screen reader, a terminal
    // client and every spam filter reads, and an HTML-only message scores worse
    // and is unreadable in exactly the clients on-call people use.
    // The instance's own name, for the reason `SendNotificationJob` gives: an
    // email signed with this product's name, to somebody who has only heard of
    // their employer's forge, reads as something they did not sign up for.
    const { setting } = await import('../Ops/settings')
    const html = await render('digest', { title: subject, url, lines: titles, appName: await setting('instance_name') })

    const result: any = await mail.send({
      to: address,
      subject,
      ...(html ? { html } : {}),
      text: `${titles.map(title => `- ${singleLine(title)}`).join('\n')}\n\n${url}\n`,
    })

    if (result?.success === false) {
      console.error('[digest] could not send:', result?.message)

      return { ok: false, error: String(result?.message ?? 'the mail driver refused it') }
    }

    return { ok: true }
  }
  catch (error) {
    console.error('[digest] could not send:', error)

    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * One push for a thread's held notifications.
 *
 * Tagged by the link, so it replaces rather than stacks on anything already
 * shown about the same thread - the same collapse `SendNotificationJob` asks
 * for. The three answers match that job's too: an instance with no push keys
 * and a recipient with no browser are permanent, a browser refusing is worth
 * trying again.
 */
async function deliverPush(userId: number, url: string, titles: readonly string[]): Promise<Attempt> {
  try {
    const { pushToUser } = await import('../Actions/Notification/push')
    const path = relative(url)

    const outcome = await pushToUser(userId, { title: headline(titles), url: path, tag: path })

    if (outcome.unconfigured)
      return { ok: false, permanent: true, error: 'push is not configured on this instance' }

    if (outcome.sent === 0 && outcome.failed === 0)
      return { ok: false, permanent: true, error: 'no browser is subscribed' }

    return outcome.sent > 0 ? { ok: true } : { ok: false, error: 'every browser refused it' }
  }
  catch (error) {
    console.error('[digest] could not push:', error)

    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * A stored link as a path on this host.
 *
 * The row keeps the absolute link because it is what an email needs; a push
 * wants the path, and its service worker supplies the host.
 */
function relative(url: string): string {
  const base = String(Bun.env.APP_URL ?? '').replace(/\/+$/, '')

  return base && url.startsWith(base) ? (url.slice(base.length) || '/') : url
}
