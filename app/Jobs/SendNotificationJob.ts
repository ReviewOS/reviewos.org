import type { EmailTemplateReference } from '@stacksjs/email'
import type { Channel } from '../Actions/Notification/delivery'
import { db } from '@stacksjs/database'
import { Job } from '@stacksjs/queue'
import { deliveryFor } from '../Actions/Notification/settings'
import { deliveryPreference } from '../Actions/Notification/preferences'
import { UNSUBSCRIBE_TTL } from '../Actions/Notification/unsubscribe'
import { dbTimestamp } from '../Actions/Support/sql'
import { singleLine } from '../Actions/Support/singleLine'

/**
 * Send one notification on one interrupting channel.
 *
 * The inbox is not here. `app/Listeners/Notify.ts` writes it inline, because it
 * is one insert per recipient and it is the channel that has to work when
 * nothing else does - a reader who opens the product should see what happened
 * whether or not mail is configured, a worker is running, or the network is up.
 * Email and push are the channels that *should* be deferred: they are slow, they
 * fail in ways worth retrying, and nobody is watching a page while they go out.
 *
 * **The decision is made here, not by the caller.** Preferences, quiet hours,
 * mutes and do-not-disturb all move between the moment something happens and
 * the moment a worker picks the job up, and the answer that matters is the one
 * true when the message would actually arrive. A caller that decided in advance
 * would send mail at 03:00 that was correct at 22:00.
 *
 * Every outcome is written to `notification_deliveries`, including the ones that
 * did not send. "Held until 09:00" and "the recipient turned email off" are
 * answers somebody will need when they ask why they did not hear about
 * something, and a log that only records successes cannot give either.
 *
 * `tries: 3` with a growing backoff. A mail server that refuses once usually
 * accepts a minute later, and one that refuses three times is not going to
 * accept the fourth - at which point the row says so and stops.
 */
export default new Job({
  name: 'SendNotificationJob',
  description: 'Deliver one notification on one channel',
  queue: 'notifications',
  tries: 3,
  backoff: 60,

  async handle(payload: {
    userId: number
    event: string
    channel: Channel
    title: string
    url: string
    /** `owner/name`, for the line under the headline. */
    repository?: string
    /** Why this recipient is getting it, in the second person. */
    reason?: string
    /** The subject and everything it sits inside, so the widest mute wins. */
    subjects?: Array<{ type: 'repository' | 'organization' | 'issue' | 'pull_request', id: number }>
  }) {
    const userId = Number(payload?.userId)
    const channel = payload?.channel

    if (!Number.isFinite(userId) || (channel !== 'email' && channel !== 'push'))
      return { ok: false, reason: 'not a deferrable channel' }

    const user = await db
      .selectFrom('users')
      .select(['id', 'email', 'handle'])
      .where('id', '=', userId)
      .executeTakeFirst()

    // A deleted account is not a failure worth retrying. Returning rather than
    // throwing is the difference between one quiet no-op and three.
    if (!user)
      return { ok: false, reason: 'recipient no longer exists' }

    const stored = await db
      .selectFrom('notification_event_preferences')
      .select(['event', 'channel', 'delivery'])
      .where('user_id', '=', userId)
      .execute()

    const preference = deliveryPreference(String(payload.event), channel, stored.map(row => ({
      event: String(row.event),
      channel: String(row.channel),
      delivery: String(row.delivery),
    })))

    if (preference === 'off') {
      await record(userId, channel, user.email, payload, 'skipped', 'the recipient turned this channel off')
      return { ok: true, sent: false, reason: 'off' }
    }

    /*
     * Nowhere to send it, so nothing to hold.
     *
     * An email held for an account with no address used to be written pending
     * and then skipped over by every digest sweep without being touched: never
     * sent, never settled, and read first on every sweep because it was the
     * oldest. The same answer `send` gives below, given before the row is
     * written rather than never.
     */
    if (preference === 'digest' && channel === 'email' && !String(user.email ?? '')) {
      await record(userId, channel, '', payload, 'skipped', 'no address on file')
      return { ok: true, sent: false, reason: 'no address on file' }
    }

    // A digest is not this job. It is recorded as pending and the digest sweep
    // is what rolls it up - sending it now would make "digest" mean "immediate
    // with extra steps", which is exactly the setting people stop trusting.
    if (preference === 'digest') {
      await record(userId, channel, user.email, payload, 'pending', 'held for the digest')
      return { ok: true, sent: false, reason: 'digest' }
    }

    const outcome = await deliveryFor({
      userId,
      channel,
      event: String(payload.event),
      subjects: payload.subjects ?? [],
      nowMs: Date.now(),
    })

    if (outcome.decision === 'drop') {
      await record(userId, channel, user.email, payload, 'skipped', outcome.because)
      return { ok: true, sent: false, reason: outcome.because }
    }

    if (outcome.decision === 'hold') {
      if (channel === 'email' && !String(user.email ?? '')) {
        await record(userId, channel, '', payload, 'skipped', 'no address on file')
        return { ok: true, sent: false, reason: 'no address on file' }
      }

      // Held, never dropped. The row carries when the window opens so the
      // digest sweep can find it and so somebody asking "why did I not hear
      // about this" gets a time rather than a shrug.
      await record(userId, channel, user.email, payload, 'pending', outcome.because)
      return { ok: true, sent: false, reason: outcome.because, deliverAtMs: outcome.deliverAtMs }
    }

    const sent = await send(channel, user, payload)

    // A permanent no is `skipped`, not `failed`. "This instance has no VAPID
    // keys" belongs in the same column as "the recipient turned this channel
    // off" - both are a state of the world, not a mail server refusing.
    await record(userId, channel, sent.recipient, payload, sent.ok ? 'sent' : (sent.permanent ? 'skipped' : 'failed'), sent.error)

    // Thrown rather than returned, so the queue retries. A refused connection
    // is the case `tries` exists for; a preference is not.
    //
    // `permanent` is the difference between "try again" and "this will never
    // work". No VAPID keys, no browser subscribed, no address on file - none of
    // those change on a retry, and throwing would spend three attempts and log
    // three failures to reach the same answer.
    if (!sent.ok && !sent.permanent)
      throw new Error(`[notification] ${channel} to ${user.handle} failed: ${sent.error}`)

    if (!sent.ok)
      return { ok: true, sent: false, reason: sent.error }

    return { ok: true, sent: true }
  },
})

/**
 * Put it on the wire.
 *
 * Both channels report the same three-way answer: sent, failed and worth
 * retrying, or permanently not going to happen. That third case is the one a
 * boolean cannot carry, and without it "this instance has no VAPID keys" costs
 * three queue attempts and three log lines to reach the answer it had at the
 * start.
 */
async function send(
  channel: Channel,
  user: { id?: number, email?: string, handle?: string },
  payload: { title: string, url: string, repository?: string, reason?: string, subjects?: Array<{ type: string, id: number }> },
): Promise<{ ok: boolean, recipient: string, error?: string, permanent?: boolean }> {
  if (channel === 'push') {
    const { pushToUser } = await import('../Actions/Notification/push')

    const outcome = await pushToUser(Number(user.id), {
      title: payload.title,
      body: payload.repository ?? '',
      url: payload.url,
      // Collapse by thread. Three notifications about one pull request replace
      // each other rather than stacking, so a device that was asleep wakes to
      // one current notification instead of three stale ones.
      tag: payload.subjects?.[0] ? `${payload.subjects[0].type}:${payload.subjects[0].id}` : undefined,
    })

    // An instance with no VAPID keys has not failed - it has not opted in. A
    // row saying "failed" would fill the log of every installation that only
    // wants email.
    if (outcome.unconfigured)
      return { ok: false, permanent: true, recipient: String(user.handle ?? ''), error: 'push is not configured on this instance' }

    // No browsers registered is not a failure either. Somebody who never opted
    // in is not owed a push, and retrying would never change that.
    if (outcome.sent === 0 && outcome.failed === 0)
      return { ok: false, permanent: true, recipient: String(user.handle ?? ''), error: 'no browser is subscribed' }

    return outcome.sent > 0
      ? { ok: true, recipient: `${outcome.sent} browser(s)` }
      : { ok: false, recipient: String(user.handle ?? ''), error: `every browser refused it` }
  }

  const address = String(user.email ?? '')

  if (!address)
    return { ok: false, recipient: '', error: 'no address on file' }

  try {
    const { buildListUnsubscribeHeaders, buildUnsubscribeUrl, mail } = await import('@stacksjs/email')

    /*
     * One tap to make it stop, scoped to this thread.
     *
     * The first subject is the thread; the repository behind it is deliberately
     * not what the link unsubscribes from. Somebody pressing Unsubscribe in an
     * email about a pull request means that pull request, and reading it as the
     * whole repository is the interpretation that loses people permanently.
     *
     * Both the footer link and the RFC 8058 header, carrying the same scope, so
     * Gmail's native button and the link at the bottom do the same thing. If
     * they differed, the button - which is what most people press - would be
     * the one doing something the reader did not ask for.
     */
    const thread = payload.subjects?.[0]
    const scope = thread ? `${thread.type}:${thread.id}` : undefined
    const options = { scope, routePrefix: '/unsubscribe' }
    const unsubscribe = scope ? buildUnsubscribeUrl(address, UNSUBSCRIBE_TTL, options) : ''

    // Both halves, always. A text part is not a fallback nobody sees: it is
    // what a screen reader, a terminal client, and every spam filter reads, and
    // an HTML-only notification scores worse and is unreadable in exactly the
    // clients used by the people most likely to be on call.
    const link = absolute(payload.url)

    /*
     * The instance's own name in the footer, not this product's.
     *
     * An email signed "ReviewOS" to somebody who has only ever heard of their
     * employer's forge reads as something they did not sign up for, and that is
     * the judgement a spam filter is making too. `instance_settings` holds it
     * because it is the first thing a self-hoster changes and the last thing
     * they should have to redeploy for.
     */
    const { setting } = await import('../Ops/settings')

    // One line, whatever the title was stored as: it is a `Subject:` header
    // below, and a CR or LF there ends the header and starts another one.
    const title = singleLine(payload.title)

    const rendered = await render('notification', {
      title,
      url: link,
      repository: payload.repository ?? '',
      reason: payload.reason ?? 'you are subscribed',
      appName: await setting('instance_name'),
      unsubscribe,
    })

    const result: any = await mail.send({
      to: address,
      // The whole sentence, not a category. It is the only part most people
      // read, and it decides whether they open the message or filter it.
      subject: title,
      ...(rendered ? { html: rendered } : {}),
      text: unsubscribe
        ? `${title}\n\n${link}\n\n--\nStop emails about this one: ${unsubscribe}\n`
        : `${title}\n\n${link}\n`,
      ...(unsubscribe ? { headers: buildListUnsubscribeHeaders(address, UNSUBSCRIBE_TTL, options) } : {}),
    })

    // It *resolves* with `{ success: false }` on a refused connection rather
    // than throwing. Awaiting it and assuming success is how a delivery log
    // fills with rows claiming somebody was reached when the mail server was
    // down the whole time, and it is the one thing that log exists to be
    // trusted about.
    if (result?.success === false)
      return { ok: false, recipient: address, error: String(result?.message ?? 'the mail driver refused it') }

    return { ok: true, recipient: address }
  }
  catch (error) {
    return { ok: false, recipient: address, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * The HTML half, or an empty string.
 *
 * Never throws. A template that will not render must not cost somebody the
 * notification: the text part is complete on its own, so a failure here means a
 * plainer email rather than no email, and that trade is not close.
 */
async function render(name: EmailTemplateReference, variables: Record<string, any>): Promise<string> {
  try {
    const { template } = await import('@stacksjs/email')
    const { html } = await template(name, { variables: variables as any })

    return String(html ?? '')
  }
  catch (error) {
    console.error(`[notification] could not render ${name}:`, error)

    return ''
  }
}

/** A link that works from outside the product. */
function absolute(url: string): string {
  const base = String(Bun.env.APP_URL ?? '').replace(/\/+$/, '')

  return url.startsWith('http') ? url : `${base}${url}`
}

/**
 * Write what happened, whatever happened.
 *
 * Never throws. A delivery log that can fail the delivery it is logging is a
 * log that makes the product less reliable than not having one.
 */
async function record(
  userId: number,
  channel: Extract<Channel, 'email' | 'push'>,
  recipient: string,
  payload: { title: string, url: string },
  status: 'sent' | 'failed' | 'skipped' | 'pending',
  detail?: string,
): Promise<void> {
  try {
    await db.insertInto('notification_deliveries').values({
      user_id: userId,
      channel,
      recipient: recipient || '',
      subject: payload.title,
      body: absolute(payload.url),
      status,
      sent_at: status === 'sent' ? dbTimestamp() : null,
      error: detail ?? null,
    }).execute()
  }
  catch (error) {
    console.error('[notification] could not record the delivery:', error)
  }
}
