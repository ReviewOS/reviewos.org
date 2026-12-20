/**
 * An AT Protocol sign-in finishes only in the browser that started it.
 *
 * The callback used to accept any state the table knew, from any browser - so
 * a sign-in started by one person and finished by another signed the second
 * into the first one's account (login CSRF). The state is now also an
 * HttpOnly cookie, and the callback compares the two before it reads the row.
 *
 * Like the rest of tests/e2e it needs a database, and skips itself when there
 * is not one.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rescue } from '@stacksjs/error-handling'

const state = `cookie-test-${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString('hex')}`

let available = false
let port = 0
let server: any = null
let db: any = null

async function callback(cookie?: string): Promise<{ status: number, body: any }> {
  const answer = await fetch(`http://127.0.0.1:${port}/api/auth/atproto/callback?state=${state}`, {
    headers: { Accept: 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
  })

  return { status: answer.status, body: await answer.json().catch(() => null) }
}

async function stillThere(): Promise<boolean> {
  return Boolean(await db.selectFrom('atproto_auth_requests').select(['id']).where('state', '=', state).executeTakeFirst())
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    const { route } = await import('@stacksjs/router')
    await injectGlobalAutoImports()
    db = (globalThis as any).db

    await route.importRoutes()
    server = await route.serve({ port: 0, hostname: '127.0.0.1' })
    port = Number((server as any)?.port ?? (server as any)?.server?.port ?? 0)

    const { dbTimestamp } = await import('../../app/Actions/Support/sql')
    await db.insertInto('atproto_auth_requests').values({
      state,
      did: 'did:plc:cookietest',
      issuer: 'https://pds.invalid',
      token_endpoint: 'https://pds.invalid/token',
      verifier: 'v',
      sealed_key: 'k',
      expires_at: dbTimestamp(new Date(Date.now() + 5 * 60_000)),
    }).execute()

    available = Boolean(port) && await stillThere()
  }
  catch (error) {
    console.warn('[atproto state] skipped:', error instanceof Error ? error.message : error)
    available = false
  }
})

afterAll(async () => {
  await rescue(() => server?.stop?.(true), undefined)
  await rescue(() => db?.deleteFrom('atproto_auth_requests').where('state', '=', state).execute(), undefined)
})

describe('the callback', () => {
  test('refuses a state this browser was never given, and leaves it unspent', async () => {
    if (!available)
      return

    expect((await callback()).status).toBe(400)
    expect((await callback('reviewos_atproto_state=somebody-elses')).status).toBe(400)
    expect(await stillThere()).toBe(true)
  })

  test('accepts it from the browser that carries it', async () => {
    if (!available)
      return

    // No code, so it stops at the next check - having got past this one and
    // spent the row, which is what a matching cookie earns.
    const answer = await callback(`reviewos_atproto_state=${state}`)
    expect(answer.status).toBe(400)
    expect(String(answer.body?.error)).toContain('did not carry a code')
    expect(await stillThere()).toBe(false)
  })
})
