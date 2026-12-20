/**
 * Turning a request into a site.
 *
 * Two ways in, and they are checked in this order:
 *
 * 1. **The instance's Pages suffix.** `owner.pages.example.com/repo/...` names
 *    an owner in the subdomain and a repository in the first path segment.
 * 2. **A site's own domain.** Anything else is looked up as a custom domain.
 *
 * The suffix is checked first because it cannot be claimed: a site whose
 * `domain` was set to `evil.pages.example.com` must not be able to answer for
 * the owner `evil`. Matching the suffix before the table means the instance's
 * own namespace always wins.
 */

import pages from '../../../config/pages'

export interface PagesRequest {
  /** The owner handle from the subdomain, when the suffix matched. */
  owner?: string
  /** The repository name from the first path segment, when the suffix matched. */
  repository?: string
  /** The remaining path inside the site. */
  path: string
  /** The full host, for the custom-domain lookup. */
  host: string
  /** Which door this came in by. */
  kind: 'suffix' | 'domain'
}

/**
 * The `Host` header, without its port and lowercased.
 *
 * The colon is not always a port separator, which is the whole difficulty. A
 * bracketed IPv6 literal is unwrapped and left alone; a bare one - `::1`, which
 * is what a local request over IPv6 arrives as - has colons of its own, and
 * stripping a trailing `:1` from it would turn the loopback address into a
 * single colon and every comparison below into a mismatch.
 */
export function normalizeHost(host: string | null | undefined): string {
  const value = String(host ?? '').trim().toLowerCase()

  const bracketed = value.match(/^\[([^\]]+)\](?::\d+)?$/)
  if (bracketed)
    return bracketed[1]!

  // One colon is a port. Two or more is an unbracketed IPv6 address, which has
  // no port to remove.
  return value.split(':').length === 2 ? value.replace(/:\d+$/, '') : value
}

/**
 * Whether Pages is configured at all.
 *
 * An instance with no `PAGES_DOMAIN` serves no site by any route, custom
 * domains included. That is not an oversight in the check: the suffix is the
 * feature's security boundary (see `config/pages.ts`), and an instance that
 * never established one has no boundary for a custom domain to sit inside
 * either.
 */
export function pagesEnabled(): boolean {
  return pages.domain.length > 0
}

/**
 * Read the owner, repository and path out of a Pages request.
 *
 * Returns null when the host is the bare suffix with no owner - `pages.example.com`
 * itself belongs to nobody, and answering it with some repository's site would
 * be a lottery.
 */
export function parsePagesRequest(host: string, pathname: string): PagesRequest | null {
  const normalized = normalizeHost(host)
  if (!normalized)
    return null

  if (pages.domain && normalized.endsWith(`.${pages.domain}`)) {
    const owner = normalized.slice(0, -(pages.domain.length + 1))

    // A single label. `a.b.pages.example.com` is not an owner called `a.b`, it
    // is a name nobody registered, and reading it as one would let a wildcard
    // certificate holder invent hosts that resolve to real owners' sites.
    if (!owner || owner.includes('.'))
      return null

    // The first path segment is the repository; everything after it, trailing
    // slash and all, is the path inside the site. Sliced off the string rather
    // than rebuilt from segments, so `/repo/guide/` stays `/guide/` - the slash
    // is what tells the resolver it is a directory.
    const rest = pathname.replace(/^\/+/, '')
    const slash = rest.indexOf('/')
    const repository = slash === -1 ? rest : rest.slice(0, slash)

    if (!repository)
      return null

    return {
      owner,
      repository,
      path: slash === -1 ? '/' : rest.slice(slash),
      host: normalized,
      kind: 'suffix',
    }
  }

  // The bare suffix, or the instance's own host: not a site. The forge's host
  // is refused here as well as when a domain is saved, because a row written
  // before that check existed would otherwise still put somebody's script on
  // the origin that holds everybody's session.
  if (!pages.domain || reservedPagesDomain(normalized))
    return null

  if (!pages.customDomains)
    return null

  return { path: pathname, host: normalized, kind: 'domain' }
}

/**
 * The host the browser asked for, which is the origin a response lands in.
 *
 * `X-Forwarded-Host` first, because the page process proxies `/_pages/` here
 * and rewrites `Host` to this process's own address on the way; the header it
 * sets in its place is the one that names the address bar. The first entry,
 * the same one the framework's router reads: a chain of trusted proxies
 * appends, and the address bar is where the chain began.
 *
 * A caller talking to this process directly can put anything in that header,
 * which is harmless for the one question it answers here. What it decides is
 * which origin a site may be served into, and a request that lies about its
 * own origin only lies to itself: a browser never sends the header, so a
 * victim's navigation always carries its real host.
 */
export function requestHost(request: any): string {
  const forwarded = String(request?.headers?.get?.('x-forwarded-host') ?? '').split(',')[0]?.trim()

  return normalizeHost(forwarded || request?.headers?.get?.('host'))
}

/**
 * The forge's own hostname, from `APP_URL`.
 *
 * `APP_URL` is a bare host in more than one deployment (the framework default is
 * `reviewos.localhost`), so a missing scheme is supplied before parsing rather
 * than treated as no host at all - which would quietly switch off every check
 * below that compares against it.
 */
export function appHost(): string {
  const configured = String(process.env.APP_URL ?? '').trim()
  if (!configured)
    return ''

  try {
    return new URL(configured.includes('://') ? configured : `https://${configured}`).hostname.toLowerCase()
  }
  catch {
    return ''
  }
}

/**
 * Why a hostname may never be a site's own domain, or null when it may.
 *
 * Two families, each with its subdomains:
 *
 * - **The forge.** A site answering for the instance's host would be the exact
 *   vulnerability the separate Pages host exists to prevent, and one on a
 *   subdomain of it is same-site with the forge: a cookie scoped to the parent
 *   reaches it, and so does every `SameSite=Lax` request it makes back.
 * - **The Pages suffix.** `acme.pages.example.com` belongs to the owner `acme`
 *   by construction. Serving already matches the suffix before the domain
 *   table, so a claim on one would never answer - but it would sit in the
 *   table as a squatted name, and refusing it says so at the moment somebody
 *   types it.
 */
export function reservedPagesDomain(domain: string): string | null {
  const host = normalizeHost(domain)
  const forge = appHost()

  if (forge && (host === forge || host.endsWith(`.${forge}`)))
    return 'That is this instance’s own address, and a site may not answer for it.'

  if (pages.domain && (host === pages.domain || host.endsWith(`.${pages.domain}`)))
    return 'Every name under the Pages host already belongs to an owner.'

  return null
}

/**
 * Whether a `/_pages/{owner}/…` request arrived at that owner's own Pages host.
 *
 * The mount is a path, and a path is answered on whatever host it was asked
 * of. Without this, `https://forge/_pages/attacker/site/x.html` served the
 * attacker's script from the forge's origin, with every signed-in reader's
 * session in reach - the whole boundary `config/pages.ts` describes, undone by
 * a URL. A gateway that rewrites `owner.pages.example.com/…` onto the mount
 * keeps the host, so the legitimate route always passes; and pinning it to the
 * named owner rather than to any Pages host stops one owner's subdomain from
 * serving another owner's site into its own origin.
 */
export function mountMayServe(host: string, owner: string): boolean {
  if (!pages.domain || !owner)
    return false

  return normalizeHost(host) === `${owner.trim().toLowerCase()}.${pages.domain}`
}
