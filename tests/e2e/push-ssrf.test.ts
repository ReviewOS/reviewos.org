// Web push sends to a URL the subscriber chose, so it is held to the same rules
// as a webhook: no redirect is followed, and one person's notification cannot
// fan out into an unbounded number of requests.
//
// The push service is a server on loopback. The address check refuses
// loopback, correctly, so the test vouches for the first hop explicitly - and
// the redirect that hop answers with is what is under test.
//
// Like the rest of tests/e2e it needs a database, and skips itself loudly when
// there is not one.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { dbTimestamp } from '../../app/Actions/Support/sql'

const created = { userId: 0 }

let available = false
let service: any = null
let servicePort = 0
let hits: string[] = []
let subscriberKeys: { p256dh: string, auth: string }

const loopback = { vet: async () => ({ allowed: true as const, address: null }) }

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

async function register(path: string, seenAt = dbTimestamp()): Promise<void> {
  await (globalThis as any).db.insertInto('push_subscriptions').values({
    user_id: created.userId,
    endpoint: `http://127.0.0.1:${servicePort}/${path}/${unique('ep')}`,
    public_key: subscriberKeys.p256dh,
    auth_secret: subscriberKeys.auth,
    user_agent: 'Mozilla/5.0 (Macintosh) Chrome/120',
    last_seen_at: seenAt,
  }).execute()
}

async function clear(): Promise<void> {
  await (globalThis as any).db.deleteFrom('push_subscriptions').where('user_id', '=', created.userId).execute()
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    await injectGlobalAutoImports()
    const db = (globalThis as any).db
    await db.selectFrom('users').select(['id']).limit(1).execute()

    const { createECDH, randomBytes } = await import('node:crypto')
    const ecdh = createECDH('prime256v1')
    ecdh.generateKeys()
    subscriberKeys = { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') }

    const { generateVapidKeys } = await import('@stacksjs/push')
    const vapid = generateVapidKeys()
    Bun.env.VAPID_PUBLIC_KEY = vapid.publicKey
    Bun.env.VAPID_PRIVATE_KEY = vapid.privateKey
    Bun.env.VAPID_SUBJECT = 'mailto:ops@example.com'

    service = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request) {
        const url = new URL(request.url)
        hits.push(url.pathname)
        await request.arrayBuffer()

        // Stands in for the metadata service, or any internal address: a
        // redirect from a "push service" to somewhere the subscriber could
        // never have registered directly.
        if (url.pathname.startsWith('/redirect/'))
          return new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${servicePort}/internal` } })

        return new Response(null, { status: 201 })
      },
    })

    servicePort = Number(service.port)

    const handle = unique('pss')
    const row: any = await db
      .insertInto('users')
      .values({ name: 'Push', email: `${handle}@example.com`, handle, password: 'x' })
      .returning(['id'])
      .executeTakeFirst()

    created.userId = Number(row?.id)
    available = true
  }
  catch (error) {
    console.warn(`[push-ssrf] skipped: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 120_000)

afterAll(async () => {
  const db = (globalThis as any).db

  try {
    if (db && created.userId) {
      await db.deleteFrom('push_subscriptions').where('user_id', '=', created.userId).execute()
      await db.deleteFrom('users').where('id', '=', created.userId).execute()
    }
  }
  finally {
    service?.stop?.(true)
  }
}, 30_000)

describe('a push service that redirects', () => {
  test('is not followed, and the redirect counts as a failure, not a delivery', async () => {
    if (!available)
      return

    const { pushToUser } = await import('../../app/Actions/Notification/push')
    await clear()
    await register('redirect')
    hits = []

    const outcome = await pushToUser(created.userId, { title: 'x', url: '/' }, loopback)

    // The old driver followed the 307 and reported the internal address's
    // answer as `sent`, which is what made the test button a port scanner.
    expect(hits.some(path => path === '/internal')).toBe(false)
    expect(outcome.sent).toBe(0)
    expect(outcome.failed).toBe(1)
    expect(outcome.pruned).toBe(0)
  })
})

describe('how many browsers one notification rings', () => {
  test('at most the cap, the most recently seen first', async () => {
    if (!available)
      return

    const { MAX_PUSH_SUBSCRIPTIONS, pushToUser } = await import('../../app/Actions/Notification/push')
    await clear()

    // Two stale ones that the cap should leave out, then a full set of fresh
    // ones.
    const old = dbTimestamp(new Date(Date.now() - 30 * 86_400_000))
    await register('stale', old)
    await register('stale', old)
    for (let i = 0; i < 10; i++)
      await register('fresh')

    hits = []
    const outcome = await pushToUser(created.userId, { title: 'x', url: '/' }, loopback)

    expect(MAX_PUSH_SUBSCRIPTIONS).toBe(10)
    expect(hits).toHaveLength(10)
    expect(hits.every(path => path.startsWith('/fresh/'))).toBe(true)
    expect(outcome.sent).toBe(10)
  })
})
