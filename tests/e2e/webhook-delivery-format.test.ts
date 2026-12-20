// What a receiver gets: the bytes for the content type it asked for, a
// signature over those bytes, and a signature it can refuse to replay.
//
// The receiver is on loopback, reached through `WEBHOOK_ALLOWED_HOSTS` the way
// tests/e2e/webhook-delivery.test.ts reaches it. Needs a database and skips
// itself loudly when there is not one.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

const created = { repositoryId: 0, ownerId: 0, webhookId: 0 }
const secret = 'a-shared-secret-for-the-format-test'
const json = JSON.stringify({ action: 'opened', title: 'a & b = c' })

let available = false
let receiver: any = null
let receiverPort = 0
let received: Array<{ headers: Record<string, string>, body: string }> = []
const previousHosts = Bun.env.WEBHOOK_ALLOWED_HOSTS

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

async function deliver(contentType: string): Promise<any> {
  await (globalThis as any).db
    .updateTable('webhooks')
    .set({ content_type: contentType })
    .where('id', '=', created.webhookId)
    .execute()

  received = []
  const job = (await import('../../app/Jobs/DeliverWebhookJob')).default

  return (job as any).handle({ webhookId: created.webhookId, event: 'pr:opened', body: json, deliveryId: 'fmt', attempt: 1 })
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    await injectGlobalAutoImports()
    const db = (globalThis as any).db
    await db.selectFrom('users').select(['id']).limit(1).execute()

    receiver = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request) {
        received.push({ headers: Object.fromEntries(request.headers.entries()), body: await request.text() })
        return new Response('ok')
      },
    })
    receiverPort = Number(receiver.port)
    Bun.env.WEBHOOK_ALLOWED_HOSTS = `127.0.0.1:${receiverPort}`

    const handle = unique('whf')
    const owner: any = await db
      .insertInto('users')
      .values({ name: 'Hook', email: `${handle}@example.com`, handle, password: 'x' })
      .returning(['id'])
      .executeTakeFirst()
    created.ownerId = Number(owner?.id)

    const repository: any = await db
      .insertInto('repositories')
      .values({
        owner_type: 'user',
        owner_id: created.ownerId,
        name: unique('repo'),
        description: 'created by the webhook format test',
        visibility: 'public',
        default_branch: 'main',
        disk_path: `x/${unique('repo')}.git`,
      })
      .returning(['id'])
      .executeTakeFirst()
    created.repositoryId = Number(repository?.id)

    const webhook: any = await db
      .insertInto('webhooks')
      .values({
        repository_id: created.repositoryId,
        url: `http://127.0.0.1:${receiverPort}/hook`,
        secret,
        events: 'pr:opened',
        content_type: 'application/json',
        active: true,
        consecutive_failures: 0,
      })
      .returning(['id'])
      .executeTakeFirst()
    created.webhookId = Number(webhook?.id)

    available = true
  }
  catch (error) {
    console.warn(`[webhook-delivery-format] skipped: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
})

afterAll(async () => {
  const db = (globalThis as any).db
  Bun.env.WEBHOOK_ALLOWED_HOSTS = previousHosts ?? ''

  try {
    if (db && created.webhookId) {
      await db.deleteFrom('webhook_deliveries').where('webhook_id', '=', created.webhookId).execute()
      await db.deleteFrom('webhooks').where('id', '=', created.webhookId).execute()
      await db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute()
      await db.deleteFrom('users').where('id', '=', created.ownerId).execute()
    }
  }
  finally {
    receiver?.stop?.(true)
  }
})

describe('a form-encoded webhook', () => {
  test('receives payload=<json>, which a form parser can read', async () => {
    if (!available)
      return

    expect((await deliver('application/x-www-form-urlencoded')).ok).toBe(true)

    const last = received[received.length - 1]!

    expect(last.headers['content-type']).toBe('application/x-www-form-urlencoded')
    expect(new URLSearchParams(last.body).get('payload')).toBe(json)
  })

  test('and the signature is over the bytes it received', async () => {
    if (!available)
      return

    const { verifySignature } = await import('../../app/Actions/Webhook/signing')
    const last = received[received.length - 1]!

    expect(verifySignature(last.body, secret, String(last.headers['x-reviewos-signature-256']))).toBe(true)
  })

  test('while the log keeps the JSON, which is what a redelivery replays', async () => {
    if (!available)
      return

    const row: any = await (globalThis as any).db
      .selectFrom('webhook_deliveries')
      .select(['payload', 'request_headers'])
      .where('webhook_id', '=', created.webhookId)
      .orderBy('id', 'desc')
      .executeTakeFirst()

    expect(String(row.payload)).toBe(json)
  })
})

describe('the timestamped signature', () => {
  test('arrives with its timestamp, and verifies over both', async () => {
    if (!available)
      return

    expect((await deliver('application/json')).ok).toBe(true)

    const { verifyTimestamped } = await import('../../app/Actions/Webhook/signing')
    const last = received[received.length - 1]!
    const timestamp = String(last.headers['x-reviewos-timestamp'])

    expect(Math.abs(Number(timestamp) - Date.now() / 1000)).toBeLessThan(60)
    expect(last.body).toBe(json)
    expect(verifyTimestamped(last.body, secret, timestamp, String(last.headers['x-reviewos-signature-v2']))).toBe(true)
  })

  test('and is redacted in the delivery log like the other one', async () => {
    if (!available)
      return

    const row: any = await (globalThis as any).db
      .selectFrom('webhook_deliveries')
      .select(['request_headers'])
      .where('webhook_id', '=', created.webhookId)
      .orderBy('id', 'desc')
      .executeTakeFirst()

    const headers = JSON.parse(String(row.request_headers))

    expect(headers['x-reviewos-signature-v2']).toBe('[redacted]')
    expect(headers['x-reviewos-signature-256']).toBe('[redacted]')
  })
})
