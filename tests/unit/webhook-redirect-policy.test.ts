// What a redirect may and may not carry with it.
//
// `WEBHOOK_ALLOWED_HOSTS` vouches for a URL somebody configured. It said
// nothing about wherever that URL's server redirects next, and honouring it on
// every hop let any repository administrator bounce a delivery off a public
// server into an allowlisted internal service. Separately, the signature
// headers are addressed to one receiver, and a redirect to another origin used
// to hand them to whoever it named, along with the body they sign.

import { afterEach, describe, expect, test } from 'bun:test'
import { mayFollowRedirect, safeFetch } from '../../app/Actions/Webhook/ssrf'
import {
  encodeBody,
  signPayload,
  signTimestamped,
  verifySignature,
  verifyTimestamped,
} from '../../app/Actions/Webhook/signing'

function resolver(table: Record<string, string[]>) {
  return async (hostname: string) => (table[hostname] ?? []).map(address => ({ address }))
}

const calls: Array<{ url: string, init: any }> = []

function transport(answers: Array<() => Response>) {
  return (async (url: any, init: any) => {
    calls.push({ url: String(url), init })
    return answers.shift()!()
  }) as unknown as typeof fetch
}

const previousHosts = Bun.env.WEBHOOK_ALLOWED_HOSTS

afterEach(() => {
  calls.length = 0
  Bun.env.WEBHOOK_ALLOWED_HOSTS = previousHosts ?? ''
})

describe('the operator allowlist', () => {
  test('still allows the configured URL to reach a host the operator named', async () => {
    Bun.env.WEBHOOK_ALLOWED_HOSTS = 'ci.internal'

    const result = await safeFetch('http://ci.internal/hook', {}, {
      fetchImpl: transport([() => new Response('ok')]),
      lookup: resolver({ 'ci.internal': ['10.0.0.5'] }),
    })

    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(1)
  })

  test('does not apply to a redirect, so a public receiver cannot bounce into it', async () => {
    Bun.env.WEBHOOK_ALLOWED_HOSTS = 'ci.internal'

    const result = await safeFetch('https://hook.example/', { method: 'POST', body: 'x' }, {
      fetchImpl: transport([
        () => new Response(null, { status: 307, headers: { location: 'http://ci.internal/admin' } }),
        () => new Response('internal secrets'),
      ]),
      lookup: resolver({ 'hook.example': ['93.184.216.34'], 'ci.internal': ['10.0.0.5'] }),
    })

    expect(result.ok).toBe(false)
    expect(!result.ok && result.refused.reason).toBe('private')
    expect(calls).toHaveLength(1)
  })

  test('nor to a redirect written as the allowlisted address itself', async () => {
    Bun.env.WEBHOOK_ALLOWED_HOSTS = '10.0.0.5'

    const result = await safeFetch('https://hook.example/', {}, {
      fetchImpl: transport([() => new Response(null, { status: 302, headers: { location: 'http://10.0.0.5/' } })]),
      lookup: resolver({ 'hook.example': ['93.184.216.34'] }),
    })

    expect(!result.ok && result.refused.reason).toBe('private')
  })

  test('and mayFollowRedirect agrees', () => {
    Bun.env.WEBHOOK_ALLOWED_HOSTS = 'ci.internal,10.0.0.5'

    expect(mayFollowRedirect('http://ci.internal/', '10.0.0.5').allowed).toBe(false)
    expect(mayFollowRedirect('http://10.0.0.5/', '10.0.0.5').allowed).toBe(false)
  })
})

describe('signature headers on a redirect', () => {
  const signed = {
    'x-reviewos-signature-256': 'sha256=abc',
    'x-reviewos-signature-v2': 'sha256=def',
    'x-reviewos-timestamp': '1700000000',
    'x-reviewos-event': 'pr:opened',
  }
  const bound = ['x-reviewos-signature-256', 'x-reviewos-signature-v2', 'x-reviewos-timestamp']

  test('are dropped when the redirect leaves the origin', async () => {
    await safeFetch('https://hook.example/', { method: 'POST', body: 'x', headers: signed }, {
      fetchImpl: transport([
        () => new Response(null, { status: 307, headers: { location: 'https://stranger.example/collect' } }),
        () => new Response('ok'),
      ]),
      lookup: resolver({ 'hook.example': ['93.184.216.34'], 'stranger.example': ['93.184.216.35'] }),
      originBoundHeaders: bound,
    })

    const second = new Headers(calls[1]!.init.headers)

    expect(calls).toHaveLength(2)
    for (const name of bound)
      expect(second.get(name)).toBeNull()
    // Everything else still goes: the receiver needs to know what it got.
    expect(second.get('x-reviewos-event')).toBe('pr:opened')
  })

  test('are kept on a redirect within the same origin', async () => {
    await safeFetch('https://hook.example/old', { method: 'POST', body: 'x', headers: signed }, {
      fetchImpl: transport([
        () => new Response(null, { status: 308, headers: { location: '/new' } }),
        () => new Response('ok'),
      ]),
      lookup: resolver({ 'hook.example': ['93.184.216.34'] }),
      originBoundHeaders: bound,
    })

    expect(new Headers(calls[1]!.init.headers).get('x-reviewos-signature-v2')).toBe('sha256=def')
  })

  test('and an Authorization header never crosses origins either', async () => {
    await safeFetch('https://hook.example/', { headers: { authorization: 'Bearer t' } }, {
      fetchImpl: transport([
        () => new Response(null, { status: 302, headers: { location: 'https://stranger.example/' } }),
        () => new Response('ok'),
      ]),
      lookup: resolver({ 'hook.example': ['93.184.216.34'], 'stranger.example': ['93.184.216.35'] }),
    })

    expect(new Headers(calls[1]!.init.headers).get('authorization')).toBeNull()
  })
})

describe('the timestamped signature', () => {
  const now = 1_700_000_000_000
  const ts = now / 1000

  test('covers the timestamp and the body together', () => {
    expect(signTimestamped('{}', 'secret', ts)).toBe(signPayload(`${ts}.{}`, 'secret'))
  })

  test('verifies a fresh delivery', () => {
    const signature = signTimestamped('{"a":1}', 'secret', ts)

    expect(verifyTimestamped('{"a":1}', 'secret', ts, signature, { now })).toBe(true)
  })

  test('refuses a replay older than the tolerance, even with a valid MAC', () => {
    const signature = signTimestamped('{"a":1}', 'secret', ts)

    expect(verifyTimestamped('{"a":1}', 'secret', ts, signature, { now: now + 301_000 })).toBe(false)
  })

  test('refuses a refreshed timestamp on an old signature', () => {
    const signature = signTimestamped('{"a":1}', 'secret', ts)

    expect(verifyTimestamped('{"a":1}', 'secret', ts + 600, signature, { now: now + 600_000 })).toBe(false)
  })

  test('refuses a timestamp that is not a whole number', () => {
    expect(verifyTimestamped('{}', 'secret', 'soon', signTimestamped('{}', 'secret', ts), { now })).toBe(false)
  })
})

describe('the form-encoded body', () => {
  test('is one payload field holding the JSON', () => {
    const json = '{"event":"pr:opened","title":"a & b = c"}'
    const sent = encodeBody(json, 'application/x-www-form-urlencoded')

    expect(new URLSearchParams(sent).get('payload')).toBe(json)
    expect(sent.startsWith('payload=')).toBe(true)
  })

  test('and a JSON webhook gets the JSON unchanged', () => {
    expect(encodeBody('{"a":1}', 'application/json')).toBe('{"a":1}')
  })

  test('the body-only signature still verifies for existing receivers', () => {
    const sent = encodeBody('{"a":1}', 'application/x-www-form-urlencoded')

    expect(verifySignature(sent, 'secret', signPayload(sent, 'secret'))).toBe(true)
  })
})
