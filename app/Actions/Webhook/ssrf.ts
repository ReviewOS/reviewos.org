/**
 * Deciding whether the server may make a request to a URL somebody typed, and
 * then making it without being talked out of the decision.
 *
 * A webhook URL is attacker-controlled and the request leaves from inside the
 * network, so it is a request to reach anything the server can reach and the
 * user cannot: the metadata service on a cloud instance, an admin panel bound
 * to localhost, a database on a private subnet. The consequence is credential
 * theft, not a broken webhook. The same is true of every other URL this server
 * fetches on a stranger's say-so: a push subscription endpoint, an AT Protocol
 * PDS, an authorization server named in a document somebody else wrote.
 *
 * The rules are deliberately a deny-by-default list of address ranges rather
 * than a hostname blocklist. A hostname is whatever DNS says it is at the
 * moment of the request, and `localtest.me` resolves to 127.0.0.1 today. So the
 * check that matters is on the resolved address, and it has to run again on
 * every redirect: a URL that passes and then 302s to `http://169.254.169.254/`
 * has defeated a check that only looked at the first hop.
 *
 * The inspectors (`inspectUrl`, `inspectAddress`) are pure and decide policy.
 * `safeFetch` is the one place that turns that policy into a request: it
 * resolves every address a name has, refuses if any of them is blocked, and
 * then connects to the address it checked rather than asking DNS a second
 * time. Checking one lookup and connecting by name through another is the gap
 * DNS rebinding lives in, and the first version of this file had it.
 */

import type { PeerCertificate } from 'node:tls'
import { Buffer } from 'node:buffer'
import { checkServerIdentity } from 'node:tls'

export type BlockReason =
  | 'scheme'
  | 'credentials'
  | 'port'
  | 'hostname'
  | 'unresolved'
  | 'loopback'
  | 'private'
  | 'link-local'
  | 'unspecified'
  | 'multicast'
  | 'reserved'
  | 'unique-local'

export interface UrlVerdict {
  allowed: boolean
  reason?: BlockReason
  message?: string
}

/**
 * How strict a caller wants the policy.
 *
 * `allowList` is the operator's `WEBHOOK_ALLOWED_HOSTS`. It is on by default
 * because webhooks are what it was written for; a caller fetching something a
 * stranger named during sign-in turns it off, because a LAN service the
 * operator vouched for as a webhook target is not one they meant to expose to
 * anybody who can type a handle.
 */
export interface GuardOptions {
  allowList?: boolean
  /** Refuse plain http. For anything that carries a credential or an identity. */
  requireHttps?: boolean
}

/** Only these two carry a webhook. Anything else is a way to reach a file or a service. */
export const ALLOWED_SCHEMES = ['http:', 'https:'] as const

/**
 * Ports a webhook may target.
 *
 * An empty list means every port, which is the default: an internal service on
 * an odd port is caught by its address, not its port number, and a port
 * allowlist mostly breaks legitimate endpoints behind reverse proxies.
 */
export const BLOCKED_PORTS = [22, 23, 25, 445, 3306, 5432, 6379, 9200, 11211, 27017] as const

/**
 * Hosts the operator has vouched for, from `WEBHOOK_ALLOWED_HOSTS`.
 *
 * Empty by default, and read from the environment rather than from a webhook
 * row - the point of this file is that a webhook URL is *not* trusted, so a
 * per-webhook override would be the same as no policy at all. The environment
 * belongs to whoever runs the server, and they are the only person entitled to
 * say that `ci.internal` is a real destination rather than an attack.
 *
 * That is a real need on a self-hosted forge. A CI runner on the same LAN is
 * the ordinary case, and a policy with no way to express it is one operators
 * work around by turning the whole check off.
 *
 * Matched on the host as written, including the port when one is given, so
 * `127.0.0.1:9000` allows one service and not every port on the machine.
 */
export function allowedHosts(): string[] {
  return String(Bun.env.WEBHOOK_ALLOWED_HOSTS ?? '')
    .split(',')
    .map(entry => entry.trim().toLowerCase())
    .filter(Boolean)
}

/** Whether the operator named this host, with or without its port. */
export function isAllowedHost(hostname: string, port?: number | string | null): boolean {
  const hosts = allowedHosts()
  if (hosts.length === 0)
    return false

  const host = String(hostname).replace(/\.$/, '').toLowerCase()

  return hosts.includes(host) || (port ? hosts.includes(`${host}:${port}`) : false)
}

/** The port a URL will actually connect to. */
function effectivePort(url: URL): number {
  return url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80)
}

/** A URL's hostname as DNS and the address rules see it. */
function bareHost(url: URL): string {
  // A trailing dot is the same host to DNS and a different string to a
  // blocklist, which is exactly how a blocklist is bypassed.
  return url.hostname.replace(/\.$/, '').toLowerCase()
}

/** Check the URL itself, before any DNS lookup. */
export function inspectUrl(raw: string, options: GuardOptions = {}): UrlVerdict {
  let url: URL
  try {
    url = new URL(raw)
  }
  catch {
    return { allowed: false, reason: 'hostname', message: 'That is not a valid URL' }
  }

  if (!(ALLOWED_SCHEMES as readonly string[]).includes(url.protocol))
    return { allowed: false, reason: 'scheme', message: 'A webhook URL must be http or https' }

  if (options.requireHttps && url.protocol !== 'https:')
    return { allowed: false, reason: 'scheme', message: 'That URL must be https' }

  // `http://user:pass@host/` leaks a credential into a log, and some clients
  // treat the userinfo as the host.
  if (url.username || url.password)
    return { allowed: false, reason: 'credentials', message: 'A webhook URL cannot carry credentials' }

  if (!url.hostname)
    return { allowed: false, reason: 'hostname', message: 'A webhook URL needs a host' }

  const hostname = bareHost(url)
  const port = effectivePort(url)

  // The operator's own list, checked before the blocks rather than after: it
  // exists precisely to name things the blocks would otherwise refuse, and a
  // list consulted afterwards could only ever allow what was allowed anyway.
  // The port is part of the match, so naming one service does not open every
  // port on that machine.
  if (options.allowList !== false && isAllowedHost(hostname, url.port || port))
    return { allowed: true }

  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local'))
    return { allowed: false, reason: 'loopback', message: 'That host is on this machine' }

  if ((BLOCKED_PORTS as readonly number[]).includes(port))
    return { allowed: false, reason: 'port', message: `Port ${port} is not a webhook endpoint` }

  // A bare address in the URL is checked here too, so an obvious attempt is
  // refused without waiting for a lookup.
  if (isIpAddress(hostname)) {
    const verdict = inspectAddress(hostname, null, options)
    if (!verdict.allowed)
      return verdict
  }

  return { allowed: true }
}

/**
 * Check an address DNS returned.
 *
 * This is the check that actually protects anything: the hostname above can be
 * anything at all, and only the address says where the packet goes.
 */
export function inspectAddress(address: string, port?: number | string | null, options: GuardOptions = {}): UrlVerdict {
  const normalized = address.trim().toLowerCase().replace(/^\[|\]$/g, '')

  // The operator named this address, so the ranges below do not apply to it.
  // Checked here as well as in the URL because the caller resolves the hostname
  // and re-checks what DNS returned: an allowance covering only the name would
  // refuse the very address it was written to permit, and a self-hosted
  // operator would conclude the setting does nothing.
  if (options.allowList !== false && isAllowedHost(normalized, port))
    return { allowed: true }

  if (normalized.includes(':')) {
    const bytes = parseIpv6(normalized)

    return bytes
      ? inspectIpv6(bytes)
      : { allowed: false, reason: 'hostname', message: 'That is not an address we can check' }
  }

  const octets = parseIpv4(normalized)

  return octets
    ? inspectIpv4(octets)
    : { allowed: false, reason: 'hostname', message: 'That is not an address we can check' }
}

/** Four octets, or null when the text is not a dotted-quad address. */
function parseIpv4(address: string): number[] | null {
  const parts = address.split('.')
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part)))
    return null

  const octets = parts.map(Number)

  return octets.every(octet => octet >= 0 && octet <= 255) ? octets : null
}

function inspectIpv4(octets: ArrayLike<number>): UrlVerdict {
  const a = octets[0]!
  const b = octets[1]!
  const c = octets[2]!

  if (a === 0)
    return { allowed: false, reason: 'unspecified', message: 'That address is not routable' }

  if (a === 127)
    return { allowed: false, reason: 'loopback', message: 'That address is on this machine' }

  // 169.254.0.0/16 covers the cloud metadata service at 169.254.169.254, which
  // hands out instance credentials to anything that asks.
  if (a === 169 && b === 254)
    return { allowed: false, reason: 'link-local', message: 'That address is link local' }

  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))
    return { allowed: false, reason: 'private', message: 'That address is on a private network' }

  // Carrier-grade NAT and the benchmarking range are not somewhere a webhook
  // endpoint lives, and both are reachable from inside some networks.
  if (a === 100 && b >= 64 && b <= 127)
    return { allowed: false, reason: 'private', message: 'That address is on a private network' }

  if (a === 192 && b === 0)
    return { allowed: false, reason: 'reserved', message: 'That address is reserved' }

  if (a === 198 && (b === 18 || b === 19))
    return { allowed: false, reason: 'reserved', message: 'That address is reserved' }

  // The two documentation ranges that 192.0.0.0/24 above does not cover.
  if ((a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113))
    return { allowed: false, reason: 'reserved', message: 'That address is reserved' }

  if (a >= 224 && a <= 239)
    return { allowed: false, reason: 'multicast', message: 'That address is multicast' }

  if (a >= 240)
    return { allowed: false, reason: 'reserved', message: 'That address is reserved' }

  return { allowed: true }
}

/**
 * An IPv6 address as its sixteen bytes, or null when it is not one.
 *
 * Parsed rather than matched as text, because the text is not stable. The
 * first version of this file recognised `::ffff:127.0.0.1` with a regular
 * expression, and the WHATWG URL parser rewrites exactly that host to
 * `[::ffff:7f00:1]` before anything here sees it - so the classic bypass was
 * the one form that got through. Bytes have one spelling.
 */
export function parseIpv6(text: string): Uint8Array | null {
  let value = String(text ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!

  if (!value.includes(':'))
    return null

  // A trailing dotted quad is two groups written in decimal.
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(value)
  if (dotted) {
    const v4 = parseIpv4(dotted[2]!)
    if (!v4)
      return null

    value = `${dotted[1]}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`
  }

  const halves = value.split('::')
  if (halves.length > 2)
    return null

  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []

  let groups: string[]
  if (halves.length === 1) {
    if (head.length !== 8)
      return null
    groups = head
  }
  else {
    if (head.length + tail.length > 7)
      return null
    groups = [...head, ...Array.from<string>({ length: 8 - head.length - tail.length }).fill('0'), ...tail]
  }

  const bytes = new Uint8Array(16)

  for (const [index, group] of groups.entries()) {
    if (!/^[0-9a-f]{1,4}$/.test(group))
      return null

    const word = Number.parseInt(group, 16)
    bytes[index * 2] = word >> 8
    bytes[index * 2 + 1] = word & 0xFF
  }

  return bytes
}

/**
 * The IPv6 rules, on bytes.
 *
 * Several IPv6 ranges are an IPv4 address in a costume: mapped (`::ffff:0:0/96`),
 * compatible (`::/96`), translated (`::ffff:0:0:0/96`), NAT64 (`64:ff9b::/96`)
 * and 6to4 (`2002::/16`). Each is checked by the IPv4 rules on the address it
 * carries, because a gateway on the path will happily deliver
 * `64:ff9b::a9fe:a9fe` to the metadata service.
 *
 * Everything outside `2000::/3` is then refused outright. That is the only
 * block IANA hands out as global unicast, so a webhook endpoint anywhere else
 * is something that should not be reachable, and deny-by-default does not need
 * the next special range to be remembered before it is exploited.
 */
function inspectIpv6(bytes: Uint8Array): UrlVerdict {
  const zero = (from: number, to: number): boolean => bytes.subarray(from, to).every(byte => byte === 0)
  const embedded = (at: number): UrlVerdict => inspectIpv4(bytes.subarray(at, at + 4))

  if (zero(0, 16))
    return { allowed: false, reason: 'unspecified', message: 'That address is not routable' }

  if (zero(0, 15) && bytes[15] === 1)
    return { allowed: false, reason: 'loopback', message: 'That address is on this machine' }

  // ::ffff:a.b.c.d, IPv4-mapped.
  if (zero(0, 10) && bytes[10] === 0xFF && bytes[11] === 0xFF)
    return embedded(12)

  // ::ffff:0:a.b.c.d, IPv4-translated.
  if (zero(0, 8) && bytes[8] === 0xFF && bytes[9] === 0xFF && zero(10, 12))
    return embedded(12)

  // ::a.b.c.d, IPv4-compatible. Deprecated, which is not the same as unrouted.
  if (zero(0, 12))
    return embedded(12)

  // 64:ff9b::/96, the well-known NAT64 prefix. The rest of 64:ff9b::/32,
  // including the local-use 64:ff9b:1::/48, is translated by gateways the
  // operator runs and is refused rather than guessed at.
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xFF && bytes[3] === 0x9B) {
    return zero(4, 12)
      ? embedded(12)
      : { allowed: false, reason: 'reserved', message: 'That address is reserved' }
  }

  // 2002::/16, 6to4: the IPv4 address is the next 32 bits.
  if (bytes[0] === 0x20 && bytes[1] === 0x02)
    return embedded(2)

  // 2001::/32, Teredo. The client address inside is obfuscated and a relay
  // will deliver to it, so there is nothing to check that is not a guess.
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00)
    return { allowed: false, reason: 'reserved', message: 'That address is reserved' }

  // 2001:db8::/32, documentation.
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0D && bytes[3] === 0xB8)
    return { allowed: false, reason: 'reserved', message: 'That address is reserved' }

  // fe80::/10
  if (bytes[0] === 0xFE && (bytes[1]! & 0xC0) === 0x80)
    return { allowed: false, reason: 'link-local', message: 'That address is link local' }

  // fec0::/10, the deprecated site-local range, which some networks still route.
  if (bytes[0] === 0xFE && (bytes[1]! & 0xC0) === 0xC0)
    return { allowed: false, reason: 'private', message: 'That address is on a private network' }

  // fc00::/7, the unique local range, which is the IPv6 private network.
  if ((bytes[0]! & 0xFE) === 0xFC)
    return { allowed: false, reason: 'unique-local', message: 'That address is on a private network' }

  if (bytes[0] === 0xFF)
    return { allowed: false, reason: 'multicast', message: 'That address is multicast' }

  if ((bytes[0]! & 0xE0) !== 0x20)
    return { allowed: false, reason: 'reserved', message: 'That address is reserved' }

  return { allowed: true }
}

/** Whether a hostname is written as a literal address rather than a name. */
export function isIpAddress(hostname: string): boolean {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname))
    return true

  return hostname.includes(':')
}

/**
 * Whether a redirect may be followed.
 *
 * Both the target URL and the address it resolved to are re-checked, because a
 * redirect is a second request the user never named and the first check said
 * nothing about it.
 */
export function mayFollowRedirect(location: string, resolvedAddress: string | null): UrlVerdict {
  // Without the operator's list. It vouches for the URL somebody configured,
  // not for wherever that URL's server chooses to send us next - see
  // `safeFetch`.
  const url = inspectUrl(location, { allowList: false })
  if (!url.allowed)
    return url

  if (resolvedAddress === null)
    return { allowed: false, reason: 'unresolved', message: 'That host did not resolve' }

  return inspectAddress(resolvedAddress, null, { allowList: false })
}

/** Every address a name resolves to. Injected in tests, which must not touch DNS. */
export type Lookup = (hostname: string) => Promise<Array<{ address: string, family?: number }>>

/** The system resolver, asked for every record rather than the first. */
export const systemLookup: Lookup = async (hostname) => {
  const { lookup } = await import('node:dns/promises')

  return await lookup(hostname, { all: true, verbatim: true })
}

export interface Destination extends UrlVerdict {
  /**
   * The address that was checked and is the one to connect to. Null when
   * there is nothing to pin: the operator vouched for the name itself, or a
   * test supplied the transport and no resolver.
   */
  address?: string | null
}

/**
 * Decide whether a URL may be requested, down to the address.
 *
 * **Every record, not the first.** A name with two A records, one public and
 * one `127.0.0.1`, passed a check that looked at whichever the resolver
 * happened to list first, and the connection then went to whichever the
 * socket layer happened to pick.
 *
 * **A name that does not resolve is refused.** The first version treated a
 * failed lookup as "not a policy question, the fetch will fail too" and
 * skipped the address check - but the fetch does its own lookup, and a
 * resolver that times out for this one and answers for that one is all an
 * attacker needs.
 */
export async function vetDestination(
  raw: string,
  options: GuardOptions & { lookup?: Lookup | null } = {},
): Promise<Destination> {
  const verdict = inspectUrl(raw, options)
  if (!verdict.allowed)
    return verdict

  const url = new URL(raw)
  const hostname = bareHost(url)
  const port = url.port || effectivePort(url)

  if (isIpAddress(hostname))
    return { allowed: true, address: hostname.replace(/^\[|\]$/g, '') }

  // The operator named this host, so its addresses are theirs to choose.
  if (options.allowList !== false && isAllowedHost(hostname, port))
    return { allowed: true, address: null }

  const lookup = options.lookup === undefined ? systemLookup : options.lookup
  if (lookup === null)
    return { allowed: true, address: null }

  let records: Array<{ address: string }> = []
  try {
    records = await lookup(hostname)
  }
  catch {
    records = []
  }

  if (records.length === 0)
    return { allowed: false, reason: 'unresolved', message: 'That host did not resolve' }

  for (const record of records) {
    // The port travels with it so an operator allowance for `10.0.0.5:9000` is
    // honoured on the resolved address too, and does not silently widen to
    // every port on that host.
    const check = inspectAddress(String(record.address), port, options)
    if (!check.allowed)
      return check
  }

  return { allowed: true, address: String(records[0]!.address) }
}

export interface SafeFetchOptions extends GuardOptions {
  /** The transport. Injected in tests; when it is, DNS is skipped unless `lookup` is given too. */
  fetchImpl?: typeof fetch
  lookup?: Lookup | null
  /** Hops to follow, each one vetted like the first. Zero returns the 3xx itself. */
  maxRedirects?: number
  /**
   * The policy check. Injected only by tests whose server is on loopback, the
   * one kind of address the real check refuses.
   */
  vet?: typeof vetDestination
  /**
   * Headers that prove something about the sender - a webhook signature, say.
   * Dropped as soon as a redirect leaves the origin that was asked for, along
   * with the credential headers `fetch` itself would drop.
   */
  originBoundHeaders?: string[]
}

/** Headers that never follow a redirect to a different origin. */
const CREDENTIAL_HEADERS = ['authorization', 'proxy-authorization', 'cookie']

export type SafeFetchResult =
  | { ok: true, response: Response, url: string }
  | { ok: false, refused: UrlVerdict }

/**
 * `fetch`, for a URL somebody else chose.
 *
 * The connection goes to the address `vetDestination` checked, not to the
 * name. For http that is the address in the URL and the name in `Host`. For
 * https it is the same plus the name as the TLS server name, and the
 * certificate is verified against the name - Bun's `fetch` honours
 * `tls.serverName` and `checkServerIdentity`, and with both set a certificate
 * for some other host still fails, so pinning costs nothing in TLS assurance.
 *
 * Redirects are never followed by `fetch`. Each hop is vetted and pinned the
 * same way, because a followed redirect is a second request to an address
 * nobody checked. A 303, or a 301/302 answering a POST, becomes a GET without
 * the body, which is what a browser does and what a receiver expects.
 *
 * A refusal is returned rather than thrown, so a caller can tell "the policy
 * said no" from "the network said no": the first is permanent and the second
 * is worth another try. A network failure still throws, as `fetch` does.
 */
export async function safeFetch(raw: string, init: RequestInit = {}, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const fetchImpl = options.fetchImpl ?? fetch
  const lookup = options.lookup !== undefined ? options.lookup : (options.fetchImpl ? null : systemLookup)
  const maxRedirects = Math.max(0, options.maxRedirects ?? 3)
  const vet = options.vet ?? vetDestination

  let target = raw
  let method = String(init.method ?? 'GET').toUpperCase()
  let body = init.body
  const headers = new Headers(init.headers)
  const origin = originOf(raw)

  for (let hop = 0; ; hop++) {
    /*
     * The operator's allowlist covers the first hop only.
     *
     * It names a URL somebody configured, and it is the operator vouching for
     * that host. A redirect is the receiver choosing a second destination, and
     * honouring the list there let anybody who can add a webhook bounce off
     * any public server into an allowlisted internal service - and read 4 KB
     * of its answer back through the delivery log.
     */
    const policy = hop === 0 ? options : { ...options, allowList: false }
    const destination = await vet(target, { ...policy, lookup })
    if (!destination.allowed)
      return { ok: false, refused: destination }

    const request = pinned(target, destination.address ?? null, headers)

    const response = await fetchImpl(request.url, {
      ...init,
      method,
      body,
      headers: request.headers,
      redirect: 'manual',
      ...(request.tls ? { tls: request.tls } : {}),
    } as RequestInit)

    const location = response.headers.get('location')
    const redirect = response.status >= 300 && response.status < 400 && location

    if (!redirect || hop >= maxRedirects)
      return { ok: true, response, url: target }

    await response.body?.cancel().catch(() => {})

    target = new URL(location, target).toString()

    // A signature is a statement to the receiver that was configured. Sent to
    // some other origin it is a credential handed to a stranger, and with the
    // body it is a delivery they can replay at the real receiver.
    if (originOf(target) !== origin) {
      for (const name of [...CREDENTIAL_HEADERS, ...(options.originBoundHeaders ?? [])])
        headers.delete(name)
    }

    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET'
      body = undefined
    }
  }
}

/** Scheme, host and port, the way a browser compares origins. */
function originOf(raw: string): string {
  try {
    return new URL(raw).origin
  }
  catch {
    return ''
  }
}

/** The request for a vetted destination: the address in the URL, the name everywhere TLS and HTTP look. */
function pinned(target: string, address: string | null, headers: HeadersInit | undefined): {
  url: string
  headers: Headers
  tls?: { serverName: string, checkServerIdentity: (host: string, cert: PeerCertificate) => Error | undefined }
} {
  const url = new URL(target)
  const merged = new Headers(headers)
  // A Host from the caller would survive a redirect to another host, and the
  // receiver would route on a name this server never checked.
  merged.delete('host')

  const hostname = bareHost(url)

  if (!address || isIpAddress(hostname))
    return { url: target, headers: merged }

  const literal = address.includes(':') ? `[${address}]` : address
  const direct = new URL(target)
  direct.hostname = literal

  merged.set('host', url.host)

  if (url.protocol !== 'https:')
    return { url: direct.toString(), headers: merged }

  return {
    url: direct.toString(),
    headers: merged,
    tls: {
      serverName: hostname,
      checkServerIdentity: (_host: string, cert: PeerCertificate) => checkServerIdentity(hostname, cert),
    },
  }
}

/**
 * At most `limit` bytes of a body, then the stream is cancelled.
 *
 * `(await response.text()).slice(0, n)` reads the whole thing first, so an
 * endpoint that answers with a gigabyte holds a worker's memory for as long as
 * it likes. The cap has to be on the read, not on what is kept.
 */
export async function readText(response: Response, limit: number): Promise<{ text: string, truncated: boolean }> {
  if (!response.body)
    return { text: '', truncated: false }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break

      chunks.push(value)
      total += value.byteLength

      if (total > limit) {
        truncated = true
        break
      }
    }
  }
  finally {
    await reader.cancel().catch(() => {})
  }

  const bytes = Buffer.concat(chunks).subarray(0, limit)

  return { text: new TextDecoder().decode(bytes), truncated }
}

/** A JSON body no larger than `limit`, or null when it is bigger or is not JSON. */
export async function readJson<T = unknown>(response: Response, limit = 256 * 1024): Promise<T | null> {
  const { text, truncated } = await readText(response, limit)
  if (truncated)
    return null

  try {
    return JSON.parse(text) as T
  }
  catch {
    return null
  }
}
