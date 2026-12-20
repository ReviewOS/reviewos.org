// Whose budget a request spends, when the request is trying to choose.
//
// The throttle used to key on whatever followed `Bearer`, and on the first
// `X-Forwarded-For` entry. Both are written by the client, so a new random
// value per request was a new, full budget per request - which is how a
// credential-stuffing run against the sign-in endpoint was never limited.

import { beforeEach, describe, expect, test } from 'bun:test'
import throttle, { resetBuckets, verifiedBearer } from '../../app/Middleware/Throttle'

function attempt(headers: Record<string, string>): any {
  const request: any = new Request('http://reviewos.test/api/auth/login', { method: 'POST', headers })
  request._middlewareParams = { throttle: '2,1m' }
  return request
}

async function refused(request: any): Promise<boolean> {
  try {
    await (throttle as any).handle(request)
    return false
  }
  catch (thrown) {
    if (thrown instanceof Response && thrown.status === 429)
      return true
    throw thrown
  }
}

beforeEach(() => resetBuckets())

describe('an unverified bearer', () => {
  test('earns no bucket of its own', async () => {
    expect(await verifiedBearer(`random-${crypto.randomUUID()}`)).toBeNull()
  })

  test('a fresh random bearer per request is still counted against the address', async () => {
    const results: boolean[] = []

    for (let i = 0; i < 4; i++)
      results.push(await refused(attempt({ 'authorization': `Bearer ${crypto.randomUUID()}`, 'x-forwarded-for': '203.0.113.9' })))

    expect(results).toEqual([false, false, true, true])
  })
})

describe('the client address', () => {
  test('a client-written first X-Forwarded-For entry does not buy a fresh budget', async () => {
    const results: boolean[] = []

    // The proxy appends what it saw on the right; the left is the client's
    // own claim, different every time.
    for (let i = 0; i < 4; i++)
      results.push(await refused(attempt({ 'x-forwarded-for': `198.51.100.${i + 1}, 203.0.113.9` })))

    expect(results).toEqual([false, false, true, true])
  })

  test('two clients the proxy saw differently are counted separately', async () => {
    expect(await refused(attempt({ 'x-forwarded-for': '203.0.113.9' }))).toBe(false)
    expect(await refused(attempt({ 'x-forwarded-for': '203.0.113.9' }))).toBe(false)
    expect(await refused(attempt({ 'x-forwarded-for': '203.0.113.10' }))).toBe(false)
  })
})
