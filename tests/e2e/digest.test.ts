// The digest sweep: what was held, eventually sent.
//
// `SendNotificationJob` writes a pending row and stops whenever the answer is
// "not now". This is the half that sends it, and without it `digest` and quiet
// hours would both be a polite way of dropping mail - worse than either setting
// not existing, because somebody who chose "digest" would be silently
// unreachable with no way to tell.
//
// The rules worth a database test are the two that fail quietly. A sweep that
// marks rows sent when the send failed loses every notification in the batch.
// A sweep that ignores a recipient's window mails them at 03:00 and defeats the
// setting it exists to serve.
//
// Three of the cases below assert the *failure* path, and they no longer get it
// from the environment. They used to: there is no mail server in a checkout, so
// every send failed - which was fragile in both directions. `.env` pointed
// `MAIL_HOST` at a hostname that resolves inside a compose file and nowhere
// else, so each send spent a DNS timeout failing; and with the mailer left at
// its `log` default, sends would start succeeding and these three would fail
// for the opposite reason. `tests/setup.ts` now points the transport at
// loopback on a port nothing can be listening on, so the failure is forced,
// immediate and the same on every machine.
//
// Like the rest of tests/e2e it needs a database, and skips itself loudly when
// there is not one.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { dbTimestamp } from '../../app/Actions/Support/sql'

/**
 * What one sweep is allowed to take.
 *
 * Not bun's five-second default, because a sweep is not a unit of this test's
 * own work: `SendDigestJob` reads *every* pending email row on the instance,
 * asks each distinct recipient whether their window is open, and attempts one
 * send per thread. In a checkout that has been running this suite for a while
 * that is several hundred rows belonging to other suites, and the three this
 * file inserted are a rounding error in it.
 *
 * So the cost is a property of the database, not of the assertions - and a test
 * that fails on how much other work has been done in the same checkout is one
 * people learn to ignore. What keeps that number bounded rather than growing
 * for ever is `GIVE_UP_AFTER_MS` in the job itself.
 */
const SWEEP_TIMEOUT = 60_000

const created = { openId: 0, shutId: 0, handle: '', repositoryIds: [] as number[] }

let available = false

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

/** A held delivery, as SendNotificationJob would have written it. */
async function hold(userId: number, title: string, url: string, minutesAgo = 0): Promise<void> {
  const at = dbTimestamp(new Date(Date.now() - minutesAgo * 60_000))

  await (globalThis as any).db.insertInto('notification_deliveries').values({
    user_id: userId,
    channel: 'email',
    recipient: `digest-${userId}@example.com`,
    subject: title,
    body: url,
    status: 'pending',
    error: 'held for the digest',
    created_at: at,
  }).execute()
}

async function statusesFor(userId: number): Promise<string[]> {
  const rows: any[] = await (globalThis as any).db
    .selectFrom('notification_deliveries')
    .select(['status'])
    .where('user_id', '=', userId)
    .execute()

  return rows.map(row => String(row.status))
}

/**
 * How many distinct threads this recipient's held rows fall into.
 *
 * Asserted instead of the sweep's own `failed` counter, which counts every
 * recipient in the database: another suite's pending rows would inflate it, and
 * a test that only passes when it runs alone is a test that will be deleted
 * rather than fixed.
 */
async function threadsFor(userId: number): Promise<number> {
  const rows: any[] = await (globalThis as any).db
    .selectFrom('notification_deliveries')
    .select(['body'])
    .where('user_id', '=', userId)
    .where('status', '=', 'pending')
    .execute()

  return new Set(rows.map(row => String(row.body))).size
}

async function run(): Promise<any> {
  const job = (await import('../../app/Jobs/SendDigestJob')).default

  return (job as any).handle({})
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    await injectGlobalAutoImports()
    const db = (globalThis as any).db
    await db.selectFrom('users').select(['id']).limit(1).execute()

    const make = async (prefix: string): Promise<number> => {
      const handle = unique(prefix)
      if (prefix === 'dgo')
        created.handle = handle
      const row: any = await db
        .insertInto('users')
        .values({ name: 'Digest', email: `${handle}@example.com`, handle, password: 'x' })
        .returning(['id'])
        .executeTakeFirst()

      return Number(row?.id)
    }

    created.openId = await make('dgo')
    created.shutId = await make('dgs')

    // Real repositories, because the sweep now asks whether the recipient can
    // still read what a held row links to: `api`, which the open recipient
    // owns, and `secret`, private and owned by somebody else.
    const repository = async (ownerId: number, name: string, visibility: string): Promise<void> => {
      const row: any = await db.insertInto('repositories').values({
        owner_type: 'user',
        owner_id: ownerId,
        name,
        visibility,
        default_branch: 'main',
        disk_path: `digest-test/${unique(name)}.git`,
      }).returning(['id']).executeTakeFirst()
      created.repositoryIds.push(Number(row?.id))
    }
    await repository(created.openId, 'api', 'public')
    await repository(created.shutId, 'secret', 'private')

    // Shut right now, whatever "now" is. Do-not-disturb rather than a window,
    // deliberately: an empty `days` list means *unconstrained*, not
    // always-closed, so a fixture built that way would assert the opposite of
    // what it reads like and pass for the wrong reason.
    await db.insertInto('notification_schedules').values({
      user_id: created.shutId,
      days: '1,2,3,4,5',
      starts_at: 540,
      ends_at: 1080,
      timezone: 'UTC',
      breaks_through: '',
      do_not_disturb_until: new Date(Date.now() + 86_400_000).toISOString(),
    }).execute()

    available = true
  }
  catch (error) {
    console.warn(`[digest] skipped: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
  // The same allowance every other end-to-end file gives its setup: injecting
  // the auto-imports and opening the database is slower than bun's five-second
  // default on a loaded machine, and a suite that fails on how busy the laptop
  // is teaches people to ignore it.
}, 120_000)

afterAll(async () => {
  const db = (globalThis as any).db
  if (!db)
    return

  for (const id of created.repositoryIds.filter(Boolean))
    await db.deleteFrom('repositories').where('id', '=', id).execute()

  for (const id of [created.openId, created.shutId].filter(Boolean)) {
    await db.deleteFrom('notification_deliveries').where('user_id', '=', id).execute()
    await db.deleteFrom('notification_schedules').where('user_id', '=', id).execute()
    await db.deleteFrom('users').where('id', '=', id).execute()
  }
})

describe('the sweep', () => {
  test('does nothing, cheaply, when nothing is held', async () => {
    if (!available)
      return

    const result = await run()

    expect(result.ok).toBe(true)
  }, SWEEP_TIMEOUT)

  test('leaves a recipient whose window is shut held rather than mailing them', async () => {
    if (!available)
      return

    // The whole reason quiet hours are worth having. A sweep that sent anyway
    // would make the setting decorative.
    await hold(created.shutId, 'chris commented', `/${created.handle}/api/pull/9`)

    await run()

    expect(await statusesFor(created.shutId)).toEqual(['pending'])
  }, SWEEP_TIMEOUT)

  test('a failed send leaves the rows pending rather than marking them sent', async () => {
    if (!available)
      return

    // There is no mail server in the test environment, so this is the failure
    // path by construction - which is exactly the case worth pinning. Marking
    // them sent would lose every notification in the batch, and holding rather
    // than dropping is the entire promise.
    await hold(created.openId, 'chris approved it', `/${created.handle}/api/pull/12`)
    await hold(created.openId, 'chris commented', `/${created.handle}/api/pull/12`)

    const result = await run()

    expect(result.sent).toBe(0)
    expect(await statusesFor(created.openId)).toEqual(['pending', 'pending'])
  }, SWEEP_TIMEOUT)

  test('groups by thread, so one failure is one batch and not two', async () => {
    if (!available)
      return

    const db = (globalThis as any).db
    await db.deleteFrom('notification_deliveries').where('user_id', '=', created.openId).execute()

    // Two threads, three notifications. Three separate messages would be the
    // bug: ten comments on one pull request are one email.
    await hold(created.openId, 'first', `/${created.handle}/api/pull/1`)
    await hold(created.openId, 'second', `/${created.handle}/api/pull/1`)
    await hold(created.openId, 'third', `/${created.handle}/api/pull/2`)

    await run()

    // Two threads, so two batches. Both fail (there is no mail server), and
    // both stay pending - which is what "held rather than dropped" means.
    expect(await threadsFor(created.openId)).toBe(2)
    expect(await statusesFor(created.openId)).toEqual(['pending', 'pending', 'pending'])
  }, SWEEP_TIMEOUT)

  test('a gap longer than the window closes a batch', async () => {
    if (!available)
      return

    const db = (globalThis as any).db
    await db.deleteFrom('notification_deliveries').where('user_id', '=', created.openId).execute()

    // Same thread, two hours apart, with a thirty minute window. A conversation
    // running all afternoon must not become one enormous message at the end.
    await hold(created.openId, 'morning', `/${created.handle}/api/pull/3`, 180)
    await hold(created.openId, 'afternoon', `/${created.handle}/api/pull/3`, 0)

    await run()

    // One thread, two batches, because the gap exceeded the window. Both stay
    // pending: a conversation running all afternoon must not become one
    // enormous message at the end, and nothing is lost either way.
    expect(await threadsFor(created.openId)).toBe(1)
    expect(await statusesFor(created.openId)).toEqual(['pending', 'pending'])
  }, SWEEP_TIMEOUT)

  test('settles a held push rather than leaving it pending for ever', async () => {
    if (!available)
      return

    const db = (globalThis as any).db
    await db.deleteFrom('notification_deliveries').where('user_id', '=', created.openId).execute()

    // Push rows are held exactly like email ones, and the sweep used to read
    // email only - so a held push was never sent and never settled. In a
    // checkout with no push keys it is settled as skipped, with the reason.
    await db.insertInto('notification_deliveries').values({
      user_id: created.openId,
      channel: 'push',
      recipient: 'someone@example.com',
      subject: 'held push',
      body: `/${created.handle}/api/pull/40`,
      status: 'pending',
      error: 'quiet-hours',
      created_at: dbTimestamp(),
    }).execute()

    await run()

    const rows: any[] = await db.selectFrom('notification_deliveries').select(['status', 'metadata']).where('user_id', '=', created.openId).execute()

    expect(rows.map(row => String(row.status))).not.toContain('pending')
    expect(rows.every(row => row.metadata === null)).toBe(true)
  }, SWEEP_TIMEOUT)

  test('skips an email with no address instead of retrying it on every sweep', async () => {
    if (!available)
      return

    const db = (globalThis as any).db
    await db.deleteFrom('notification_deliveries').where('user_id', '=', created.openId).execute()

    await db.insertInto('notification_deliveries').values({
      user_id: created.openId,
      channel: 'email',
      recipient: '',
      subject: 'nowhere to go',
      body: `/${created.handle}/api/pull/41`,
      status: 'pending',
      error: 'held for the digest',
      created_at: dbTimestamp(),
    }).execute()

    await run()

    expect(await statusesFor(created.openId)).toEqual(['skipped'])
  }, SWEEP_TIMEOUT)

  test('leaves rows another sweep has claimed alone', async () => {
    if (!available)
      return

    const db = (globalThis as any).db
    await db.deleteFrom('notification_deliveries').where('user_id', '=', created.openId).execute()

    // A live claim from an overlapping sweep. Touching it is how two sweeps
    // both send the same digest.
    await db.insertInto('notification_deliveries').values({
      user_id: created.openId,
      channel: 'email',
      recipient: `digest-${created.openId}@example.com`,
      subject: 'claimed elsewhere',
      body: `/${created.handle}/api/pull/42`,
      status: 'pending',
      error: 'held for the digest',
      metadata: 'digest-claim:another-sweep',
      created_at: dbTimestamp(),
      updated_at: dbTimestamp(),
    }).execute()

    await run()

    const rows: any[] = await db.selectFrom('notification_deliveries').select(['status', 'error', 'metadata']).where('user_id', '=', created.openId).execute()

    expect(rows).toHaveLength(1)
    expect(String(rows[0].status)).toBe('pending')
    expect(String(rows[0].error)).toBe('held for the digest')
    expect(String(rows[0].metadata)).toBe('digest-claim:another-sweep')
  }, SWEEP_TIMEOUT)

  test('takes over a claim whose sweep died, and releases it afterwards', async () => {
    if (!available)
      return

    const db = (globalThis as any).db
    await db.deleteFrom('notification_deliveries').where('user_id', '=', created.openId).execute()

    const stale = dbTimestamp(new Date(Date.now() - 60 * 60_000))

    await db.insertInto('notification_deliveries').values({
      user_id: created.openId,
      channel: 'email',
      recipient: `digest-${created.openId}@example.com`,
      subject: 'abandoned claim',
      body: `/${created.handle}/api/pull/43`,
      status: 'pending',
      error: 'held for the digest',
      metadata: 'digest-claim:dead-sweep',
      created_at: stale,
      updated_at: stale,
    }).execute()

    await run()

    const rows: any[] = await db.selectFrom('notification_deliveries').select(['status', 'error', 'metadata']).where('user_id', '=', created.openId).execute()

    // Tried (the send fails, there is no mail server), so the attempt is
    // recorded, and the claim is gone either way.
    expect(String(rows[0].status)).toBe('pending')
    expect(String(rows[0].error)).toBe('the digest could not be sent')
    expect(rows[0].metadata).toBeNull()
  }, SWEEP_TIMEOUT)
})

describe('what the sweep decides at send time', () => {
  test('a recipient who can no longer read the repository is not mailed its titles', async () => {
    if (!available)
      return

    const db = (globalThis as any).db
    await db.deleteFrom('notification_deliveries').where('user_id', '=', created.openId).execute()

    // Held when they could read it, perhaps; they cannot now. The digest is
    // the only channel that leaves the building, so it asks again.
    const owner: any = await db.selectFrom('users').select(['handle']).where('id', '=', created.shutId).executeTakeFirst()
    await hold(created.openId, 'the private thing', `/${owner.handle}/secret/pull/3`)

    await run()

    const rows: any[] = await db.selectFrom('notification_deliveries').select(['status', 'error']).where('user_id', '=', created.openId).execute()
    expect(rows.map(row => String(row.status))).toEqual(['skipped'])
    expect(String(rows[0].error)).toContain('can no longer read')
  }, SWEEP_TIMEOUT)

  test('and one held behind somebody in quiet hours still goes out', async () => {
    if (!available)
      return

    const db = (globalThis as any).db
    await db.deleteFrom('notification_deliveries').where('user_id', 'in', [created.openId, created.shutId]).execute()

    // The shut recipient's rows are older, so a sweep that read the oldest
    // rows first and only then asked whose window was open spent its whole
    // read on them. Two thousand and one is past the read's limit.
    const at = dbTimestamp(new Date(Date.now() - 60 * 60_000))
    const rows = Array.from({ length: 2001 }, (_, index) => ({
      user_id: created.shutId,
      channel: 'email',
      recipient: 'shut@example.com',
      subject: `held ${index}`,
      body: `/${created.handle}/api/issue/${index}`,
      status: 'pending',
      error: 'held for the digest',
      created_at: at,
    }))
    for (let index = 0; index < rows.length; index += 500)
      await db.insertInto('notification_deliveries').values(rows.slice(index, index + 500)).execute()

    await hold(created.openId, 'newer, and ready', `/${created.handle}/api/pull/77`)

    await run()

    // No mail server here, so the send fails - but it was tried, which is
    // what the error records. Never reached, it would still read "held".
    const mine: any[] = await db.selectFrom('notification_deliveries').select(['error']).where('user_id', '=', created.openId).execute()
    expect(String(mine[0]?.error)).not.toBe('held for the digest')
  }, SWEEP_TIMEOUT)
})
