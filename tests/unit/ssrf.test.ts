// The SSRF guard.
//
// This is the highest-risk code in the webhook feature: the URL is supplied by
// whoever can create a webhook, and the request leaves from inside the network.
// The cases below are the ones that actually get used — the cloud metadata
// address, a hostname that resolves to loopback, an IPv4-mapped IPv6 address,
// and a redirect that only turns hostile on the second hop.

import { afterEach, describe, expect, test } from 'bun:test'
import { inspectAddress, inspectUrl, isIpAddress, mayFollowRedirect, parseIpv6, readText, safeFetch, vetDestination } from '../../app/Actions/Webhook/ssrf'

describe('inspectUrl', () => {
  test('allows an ordinary https endpoint', () => {
    expect(inspectUrl('https://example.com/hooks/reviewos').allowed).toBe(true)
  })

  test('allows http, which plenty of internal-to-external endpoints still use', () => {
    expect(inspectUrl('http://example.com/hook').allowed).toBe(true)
  })

  test('refuses a scheme that is not http', () => {
    expect(inspectUrl('file:///etc/passwd').reason).toBe('scheme')
    expect(inspectUrl('gopher://example.com/').reason).toBe('scheme')
    expect(inspectUrl('ftp://example.com/').reason).toBe('scheme')
  })

  test('refuses credentials in the URL', () => {
    expect(inspectUrl('https://user:secret@example.com/hook').reason).toBe('credentials')
  })

  test('refuses localhost by name', () => {
    expect(inspectUrl('http://localhost:8080/hook').reason).toBe('loopback')
    expect(inspectUrl('http://api.localhost/hook').reason).toBe('loopback')
    expect(inspectUrl('http://printer.local/hook').reason).toBe('loopback')
  })

  test('refuses localhost written with a trailing dot', () => {
    // The same host to DNS, a different string to a naive blocklist.
    expect(inspectUrl('http://localhost./hook').reason).toBe('loopback')
  })

  test('refuses a literal loopback address', () => {
    expect(inspectUrl('http://127.0.0.1/hook').reason).toBe('loopback')
    expect(inspectUrl('http://127.1.2.3/hook').reason).toBe('loopback')
  })

  test('refuses the cloud metadata address', () => {
    // The one that hands out instance credentials to anything that asks.
    expect(inspectUrl('http://169.254.169.254/latest/meta-data/').reason).toBe('link-local')
  })

  test('refuses private ranges', () => {
    expect(inspectUrl('http://10.0.0.5/hook').reason).toBe('private')
    expect(inspectUrl('http://172.16.4.1/hook').reason).toBe('private')
    expect(inspectUrl('http://172.31.255.255/hook').reason).toBe('private')
    expect(inspectUrl('http://192.168.1.1/hook').reason).toBe('private')
  })

  test('allows the public addresses adjacent to those ranges', () => {
    // 172.15 and 172.32 are public; only 172.16 to 172.31 are not.
    expect(inspectUrl('http://172.15.0.1/hook').allowed).toBe(true)
    expect(inspectUrl('http://172.32.0.1/hook').allowed).toBe(true)
    expect(inspectUrl('http://11.0.0.1/hook').allowed).toBe(true)
  })

  test('refuses a port that belongs to a service, not a webhook', () => {
    expect(inspectUrl('http://example.com:22/hook').reason).toBe('port')
    expect(inspectUrl('http://example.com:6379/hook').reason).toBe('port')
    expect(inspectUrl('http://example.com:5432/hook').reason).toBe('port')
  })

  test('allows ordinary web ports', () => {
    expect(inspectUrl('https://example.com:8443/hook').allowed).toBe(true)
    expect(inspectUrl('http://example.com:3000/hook').allowed).toBe(true)
  })

  test('refuses something that is not a URL at all', () => {
    expect(inspectUrl('not a url').allowed).toBe(false)
    expect(inspectUrl('').allowed).toBe(false)
  })

  test('allows a hostname that merely looks alarming', () => {
    // The name is not the check; the resolved address is.
    expect(inspectUrl('https://localhost.example.com/hook').allowed).toBe(true)
  })
})

describe('inspectAddress', () => {
  test('allows a public address', () => {
    expect(inspectAddress('93.184.216.34').allowed).toBe(true)
  })

  test('refuses loopback, private, and link-local', () => {
    expect(inspectAddress('127.0.0.1').reason).toBe('loopback')
    expect(inspectAddress('10.1.2.3').reason).toBe('private')
    expect(inspectAddress('169.254.169.254').reason).toBe('link-local')
  })

  test('refuses 0.0.0.0, which reaches every local interface', () => {
    expect(inspectAddress('0.0.0.0').reason).toBe('unspecified')
  })

  test('refuses carrier-grade NAT', () => {
    expect(inspectAddress('100.64.0.1').reason).toBe('private')
    expect(inspectAddress('100.127.255.255').reason).toBe('private')
  })

  test('allows the public addresses either side of that range', () => {
    expect(inspectAddress('100.63.255.255').allowed).toBe(true)
    expect(inspectAddress('100.128.0.1').allowed).toBe(true)
  })

  test('refuses multicast and reserved space', () => {
    expect(inspectAddress('224.0.0.1').reason).toBe('multicast')
    expect(inspectAddress('255.255.255.255').reason).toBe('reserved')
    expect(inspectAddress('198.18.0.1').reason).toBe('reserved')
  })

  test('refuses IPv6 loopback and unspecified', () => {
    expect(inspectAddress('::1').reason).toBe('loopback')
    expect(inspectAddress('::').reason).toBe('unspecified')
  })

  test('refuses an IPv4-mapped loopback, which is the classic bypass', () => {
    expect(inspectAddress('::ffff:127.0.0.1').reason).toBe('loopback')
    expect(inspectAddress('::ffff:169.254.169.254').reason).toBe('link-local')
  })

  test('refuses IPv6 link-local and unique-local', () => {
    expect(inspectAddress('fe80::1').reason).toBe('link-local')
    expect(inspectAddress('fd00::1').reason).toBe('unique-local')
    expect(inspectAddress('fc00::1').reason).toBe('unique-local')
  })

  test('refuses an IPv6 zone-qualified link-local', () => {
    expect(inspectAddress('fe80::1%en0').reason).toBe('link-local')
  })

  test('allows a public IPv6 address', () => {
    expect(inspectAddress('2606:2800:220:1:248:1893:25c8:1946').allowed).toBe(true)
  })

  test('strips the brackets a URL host carries', () => {
    expect(inspectAddress('[::1]').reason).toBe('loopback')
  })

  test('refuses something that is not an address', () => {
    expect(inspectAddress('example.com').allowed).toBe(false)
    expect(inspectAddress('999.1.1.1').allowed).toBe(false)
  })
})

describe('isIpAddress', () => {
  test('recognises v4 and v6 literals', () => {
    expect(isIpAddress('192.168.1.1')).toBe(true)
    expect(isIpAddress('::1')).toBe(true)
  })

  test('a name is not an address', () => {
    expect(isIpAddress('example.com')).toBe(false)
  })
})

describe('mayFollowRedirect', () => {
  test('allows a redirect to another public endpoint', () => {
    expect(mayFollowRedirect('https://other.example.com/hook', '93.184.216.34').allowed).toBe(true)
  })

  test('refuses a redirect to the metadata service', () => {
    // The whole reason redirects are re-checked: the first hop was innocent.
    expect(mayFollowRedirect('http://169.254.169.254/', '169.254.169.254').reason).toBe('link-local')
  })

  test('refuses a public-looking host that resolves somewhere private', () => {
    expect(mayFollowRedirect('https://sneaky.example.com/', '127.0.0.1').reason).toBe('loopback')
  })

  test('refuses a redirect to a scheme change', () => {
    expect(mayFollowRedirect('file:///etc/passwd', null).reason).toBe('scheme')
  })

  test('refuses when the host did not resolve', () => {
    expect(mayFollowRedirect('https://example.com/', null).allowed).toBe(false)
  })
})

describe('IPv6 forms that carry an IPv4 address', () => {
  // The WHATWG URL parser rewrites the host before the guard sees it, so the
  // dotted form a regular expression looked for never arrives. Each of these
  // was allowed by the first version.
  test('the URL parser rewrites a mapped address, and it is still refused', () => {
    expect(new URL('http://[::ffff:169.254.169.254]/').hostname).toBe('[::ffff:a9fe:a9fe]')
    expect(inspectUrl('http://[::ffff:169.254.169.254]/').reason).toBe('link-local')
    expect(inspectUrl('http://[::ffff:127.0.0.1]/').reason).toBe('loopback')
    expect(inspectUrl('http://[::ffff:10.0.0.1]/').reason).toBe('private')
  })

  test('refuses IPv4-compatible, translated, NAT64 and 6to4 forms of a blocked address', () => {
    expect(inspectUrl('http://[::127.0.0.1]/').reason).toBe('loopback')
    expect(inspectAddress('::ffff:0:7f00:1').reason).toBe('loopback')
    expect(inspectUrl('http://[64:ff9b::a9fe:a9fe]/').reason).toBe('link-local')
    expect(inspectUrl('http://[64:ff9b::10.1.2.3]/').reason).toBe('private')
    expect(inspectUrl('http://[2002:7f00:1::]/').reason).toBe('loopback')
    expect(inspectUrl('http://[2002:a9fe:a9fe::1]/').reason).toBe('link-local')
  })

  test('allows the same forms of a public address', () => {
    expect(inspectUrl('http://[::ffff:8.8.8.8]/').allowed).toBe(true)
    expect(inspectAddress('64:ff9b::808:808').allowed).toBe(true)
    expect(inspectAddress('2002:808:808::1').allowed).toBe(true)
  })

  test('refuses Teredo, NAT64 local-use, site-local and anything outside global unicast', () => {
    expect(inspectAddress('2001:0:4136:e378:8000:63bf:3fff:fdd2').reason).toBe('reserved')
    expect(inspectAddress('64:ff9b:1::a').reason).toBe('reserved')
    expect(inspectAddress('fec0::1').reason).toBe('private')
    expect(inspectAddress('100::1').reason).toBe('reserved')
    expect(inspectAddress('2001:db8::1').reason).toBe('reserved')
    expect(inspectAddress('::2').allowed).toBe(false)
  })

  test('parses to sixteen bytes and rejects what is not an address', () => {
    expect([...parseIpv6('::1')!]).toEqual([...Array.from({ length: 15 }).fill(0), 1])
    expect([...parseIpv6('::ffff:1.2.3.4')!].slice(10)).toEqual([0xFF, 0xFF, 1, 2, 3, 4])
    expect(parseIpv6('1::2::3')).toBeNull()
    expect(parseIpv6('12345::')).toBeNull()
    expect(parseIpv6('1:2:3:4:5:6:7:8:9')).toBeNull()
    expect(parseIpv6('example.com')).toBeNull()
  })
})

/** A resolver that answers from a table, so no test reaches real DNS. */
function resolver(table: Record<string, string[]>) {
  return async (hostname: string) => {
    const answers = table[hostname]
    if (!answers)
      throw new Error('ENOTFOUND')
    return answers.map(address => ({ address }))
  }
}

describe('vetDestination', () => {
  test('refuses a name that does not resolve, rather than skipping the check', async () => {
    const verdict = await vetDestination('https://nowhere.example/', { lookup: resolver({}) })
    expect(verdict.allowed).toBe(false)
    expect(verdict.reason).toBe('unresolved')
  })

  test('refuses when any record is blocked, not only the first', async () => {
    const verdict = await vetDestination('https://split.example/', {
      lookup: resolver({ 'split.example': ['93.184.216.34', '127.0.0.1'] }),
    })
    expect(verdict.reason).toBe('loopback')
  })

  test('returns the checked address to connect to', async () => {
    const verdict = await vetDestination('https://ok.example/', {
      lookup: resolver({ 'ok.example': ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'] }),
    })
    expect(verdict).toMatchObject({ allowed: true, address: '93.184.216.34' })
  })

  test('requires https when asked to', async () => {
    expect((await vetDestination('http://ok.example/', { requireHttps: true, lookup: null })).reason).toBe('scheme')
  })
})

describe('safeFetch', () => {
  const calls: Array<{ url: string, init: any }> = []

  afterEach(() => {
    calls.length = 0
  })

  function transport(answers: Array<() => Response>) {
    return (async (url: any, init: any) => {
      calls.push({ url: String(url), init })
      return answers.shift()!()
    }) as unknown as typeof fetch
  }

  test('connects to the address it checked, with the name in Host', async () => {
    const result = await safeFetch('http://hook.example:8080/path?q=1', { method: 'POST', body: 'x' }, {
      fetchImpl: transport([() => new Response('ok')]),
      lookup: resolver({ 'hook.example': ['93.184.216.34'] }),
    })

    expect(result.ok).toBe(true)
    expect(calls[0]!.url).toBe('http://93.184.216.34:8080/path?q=1')
    expect(new Headers(calls[0]!.init.headers).get('host')).toBe('hook.example:8080')
    expect(calls[0]!.init.redirect).toBe('manual')
  })

  test('pins https too, keeping the name for TLS', async () => {
    await safeFetch('https://hook.example/x', {}, {
      fetchImpl: transport([() => new Response('ok')]),
      lookup: resolver({ 'hook.example': ['2606:2800:220:1:248:1893:25c8:1946'] }),
    })

    expect(calls[0]!.url).toBe('https://[2606:2800:220:1:248:1893:25c8:1946]/x')
    expect(calls[0]!.init.tls.serverName).toBe('hook.example')
    expect(typeof calls[0]!.init.tls.checkServerIdentity).toBe('function')
  })

  test('vets every redirect, and refuses one that turns private', async () => {
    const result = await safeFetch('https://hook.example/', {}, {
      fetchImpl: transport([() => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/' } })]),
      lookup: resolver({ 'hook.example': ['93.184.216.34'] }),
    })

    expect(result.ok).toBe(false)
    expect(!result.ok && result.refused.reason).toBe('link-local')
    expect(calls).toHaveLength(1)
  })

  test('refuses a redirect to a name that rebinds to loopback', async () => {
    const result = await safeFetch('https://hook.example/', {}, {
      fetchImpl: transport([() => new Response(null, { status: 307, headers: { location: 'https://rebind.example/' } })]),
      lookup: resolver({ 'hook.example': ['93.184.216.34'], 'rebind.example': ['127.0.0.1'] }),
    })

    expect(!result.ok && result.refused.reason).toBe('loopback')
  })

  test('turns a POST into a GET on 303, and follows to the vetted address', async () => {
    const result = await safeFetch('https://hook.example/', { method: 'POST', body: 'payload' }, {
      fetchImpl: transport([
        () => new Response(null, { status: 303, headers: { location: '/done' } }),
        () => new Response('done'),
      ]),
      lookup: resolver({ 'hook.example': ['93.184.216.34'] }),
    })

    expect(result.ok && result.url).toBe('https://hook.example/done')
    expect(calls[1]!.init.method).toBe('GET')
    expect(calls[1]!.init.body).toBeUndefined()
  })

  test('with no redirects allowed, hands back the 3xx itself', async () => {
    const result = await safeFetch('https://hook.example/', {}, {
      fetchImpl: transport([() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } })]),
      lookup: resolver({ 'hook.example': ['93.184.216.34'] }),
      maxRedirects: 0,
    })

    expect(result.ok && result.response.status).toBe(302)
    expect(calls).toHaveLength(1)
  })

  test('refuses a literal private address without touching the transport', async () => {
    const result = await safeFetch('http://[::ffff:7f00:1]/', {}, { fetchImpl: transport([]) })

    expect(!result.ok && result.refused.reason).toBe('loopback')
    expect(calls).toHaveLength(0)
  })

  test('the Host header really reaches the server it was pinned to', async () => {
    // Local only: a server on loopback, allowed by the operator list, reached
    // through a name that resolves to it. Proves Bun's fetch sends the Host
    // this sets rather than the address in the URL.
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: request => new Response(request.headers.get('host')) })
    const previous = Bun.env.WEBHOOK_ALLOWED_HOSTS
    Bun.env.WEBHOOK_ALLOWED_HOSTS = `127.0.0.1:${server.port}`

    try {
      const result = await safeFetch(`http://hook.example:${server.port}/`, {}, {
        lookup: resolver({ 'hook.example': ['127.0.0.1'] }),
      })

      expect(result.ok && await result.response.text()).toBe(`hook.example:${server.port}`)
    }
    finally {
      Bun.env.WEBHOOK_ALLOWED_HOSTS = previous ?? ''
      server.stop(true)
    }
  })
})

describe('readText', () => {
  test('stops reading at the limit and cancels the stream', async () => {
    let pulled = 0
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1
        controller.enqueue(new Uint8Array(1024).fill(97))
      },
      cancel() {
        cancelled = true
      },
    })

    const { text, truncated } = await readText(new Response(body), 4096)

    expect(text.length).toBe(4096)
    expect(truncated).toBe(true)
    expect(cancelled).toBe(true)
    expect(pulled).toBeLessThan(10)
  })

  test('reads a short body whole', async () => {
    expect(await readText(new Response('hello'), 4096)).toEqual({ text: 'hello', truncated: false })
  })
})
