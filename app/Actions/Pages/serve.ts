/**
 * Answering a request for a published site.
 *
 * The read half of Pages: host to site, URL to file, file to response. Nothing
 * here writes, and nothing here builds.
 *
 * ## Access is the repository's access, not a second system
 *
 * A `repository` site is readable by whoever may read the repository, which for
 * a public one is everybody and for a private one is a member with a session.
 * Deciding that here, from the same rows the forge decides it from, is the only
 * way the two can stay in agreement: a Pages ACL of its own would be a second
 * answer to "may this person see this code", and the two would disagree on the
 * day somebody's access is revoked.
 */

import { db } from '@stacksjs/database'
import { join } from 'node:path'
import pages from '../../../config/pages'
import { mountMayServe, normalizeHost, parsePagesRequest, pagesEnabled, requestHost } from './host'
import { contentTypeFor, resolveSitePath, siteDirectory, siteForDomain, siteFor } from './site'
import type { PagesSiteRow } from './site'
import { rescue } from '@stacksjs/error-handling'

/** What a Pages request resolved to, before any file is read. */
export interface ResolvedPagesTarget {
  site: PagesSiteRow
  repositoryId: number
  /** The path inside the site, e.g. `guide/index.html`. */
  file: string
}

/**
 * The repository a suffix request names, or null.
 *
 * The owner is a handle, which can be a user or an organization - the same
 * ambiguity every other route in this product resolves, and it is resolved the
 * same way rather than by guessing from the shape of the name.
 */
async function repositoryFor(owner: string, name: string): Promise<number | null> {
  const { findRepositoryByPath } = await import('../Git/access')
  const repository: any = await findRepositoryByPath(owner, name).catch(() => null)

  return repository ? Number(repository.id) : null
}

/**
 * Turn a request into a site and a file path, or null when it is not a Pages
 * request at all.
 *
 * Null and "404" are deliberately different answers. Null means the router
 * should carry on and let the forge answer, which is what has to happen for
 * every request to the instance's own host. A 404 means this *was* a Pages
 * request and there is nothing there.
 */
export async function resolvePagesTarget(host: string, pathname: string): Promise<ResolvedPagesTarget | null | 'not-found'> {
  if (!pagesEnabled())
    return null

  const parsed = parsePagesRequest(host, pathname)
  if (!parsed)
    return null

  const site = parsed.kind === 'domain'
    ? await siteForDomain(parsed.host)
    : await siteOfRepository(parsed.owner!, parsed.repository!)

  if (!site || !site.enabled || !site.live_sha)
    return 'not-found'

  const file = resolveSitePath(parsed.path)
  if (!file)
    return 'not-found'

  return { site, repositoryId: site.repository_id, file }
}

async function siteOfRepository(owner: string, name: string): Promise<PagesSiteRow | null> {
  const repositoryId = await repositoryFor(owner, name)

  return repositoryId ? await siteFor(repositoryId) : null
}

/**
 * Whether this request may read this site, and whether the answer may be shared.
 *
 * A `public` site is readable by anybody, whatever the repository is - that is
 * what the setting means, and it is the one an owner picks deliberately to
 * publish a private repository's documentation.
 *
 * Otherwise the repository decides. A public repository is readable by
 * everybody; a private one needs a caller who may read it.
 *
 * `shared` is whether a cache between this process and the reader may keep the
 * response for the next person. Only when anybody could have read it: a
 * private repository's site was checked against one reader's access, and a
 * `public` cache-control on it hands the page to whoever asks the same proxy
 * next, after the check that mattered has already run.
 */
export async function siteAccess(site: PagesSiteRow, userId: number | null): Promise<{ readable: boolean, shared: boolean }> {
  if (site.visibility === 'public')
    return { readable: true, shared: true }

  const repository = await rescue(() => db
    .selectFrom('repositories')
    .select(['id', 'visibility', 'owner_type', 'owner_id', 'is_archived'])
    .where('id', '=', site.repository_id)
    .executeTakeFirst(), null)

  if (!repository)
    return { readable: false, shared: false }

  // The same question `git clone` asks, answered by the same function. A second
  // implementation of "may this person read this repository" is a second answer,
  // and the two would disagree on the day somebody's access is revoked.
  const { mayUseService } = await import('../Git/access')
  const readable = await mayUseService(repository as any, userId, 'upload-pack').catch(() => false)

  return { readable, shared: readable && String(repository.visibility) === 'public' }
}

/** Whether this request may read this site. See `siteAccess`. */
export async function mayReadSite(site: PagesSiteRow, userId: number | null): Promise<boolean> {
  return (await siteAccess(site, userId)).readable
}

const NOT_FOUND_HEADERS = { 'content-type': 'text/plain; charset=utf-8' }

/** Where the owner and repository live when the path carries them. */
export const PAGES_MOUNT = '/_pages/'

/**
 * Answer a request that reached one of the two Pages doors in `routes/pages.ts`.
 *
 * A mounted request carries the owner and repository in the path; a host
 * request carries them in the subdomain and the first segment. Both are
 * normalised into the pair the resolver takes, so the resolver never has to
 * know which door a request came through.
 *
 * The mount is only answered on the owner's own Pages host (`mountMayServe`).
 * It was answered on every host, the forge's included, which made the Pages
 * origin boundary a convention a URL could step around.
 */
export async function answerPagesRequest(request: any): Promise<Response> {
  const url = new URL(request.url)

  if (url.pathname.startsWith(PAGES_MOUNT)) {
    const rest = url.pathname.slice(PAGES_MOUNT.length)
    const slash = rest.indexOf('/')
    const owner = slash === -1 ? rest : rest.slice(0, slash)
    const remainder = slash === -1 ? '' : rest.slice(slash + 1)
    const nextSlash = remainder.indexOf('/')
    const repository = nextSlash === -1 ? remainder : remainder.slice(0, nextSlash)

    // 404 rather than a redirect to the right host: a forge URL that bounces to
    // somebody's site is an open redirect with the forge's name on the link.
    if (!owner || !repository || !mountMayServe(requestHost(request), owner))
      return new Response('Not found', { status: 404, headers: NOT_FOUND_HEADERS })

    // Rebuilt as the host form so one resolver answers both doors. The
    // alternative is two paths through the same permission check, which is one
    // more than a permission check may have.
    const inner = nextSlash === -1 ? '/' : remainder.slice(nextSlash)
    const target = await resolvePagesTarget(`${owner.toLowerCase()}.${pages.domain}`, `/${repository}${inner}`)

    return await answerTarget(target, request)
  }

  const host = normalizeHost(request.headers?.get?.('host'))

  return await answerTarget(await resolvePagesTarget(host, url.pathname), request)
}

async function answerTarget(target: Awaited<ReturnType<typeof resolvePagesTarget>>, request: any): Promise<Response> {
  // `null` means "not a Pages request". Through these routes that can only be
  // a request for the forge that reached the catch-all, which is a 404 either
  // way - but the two are still distinguished, because the resolver's callers
  // outside this file need the difference.
  if (target === null || target === 'not-found')
    return new Response('Not found', { status: 404, headers: NOT_FOUND_HEADERS })

  /*
   * The reader, through the one helper that knows every way a request can say
   * who it is. This read `request.user?.id`, and `request.user` is a method,
   * so it was always undefined: every site that was not `public` answered 404
   * to everybody, its own owner included.
   */
  const { currentUser } = await import('../Identity/lookup')
  const reader = await currentUser(request).catch(() => null)
  const access = await siteAccess(target.site, reader?.id ?? null)

  if (!access.readable) {
    /*
     * 404, never 403.
     *
     * A private repository's site must not confirm that it exists. "You may not
     * read this" is the same disclosure as the repository listing itself, and
     * the whole point of a `repository`-visibility site is that it is invisible
     * to anybody who cannot already see the repository.
     */
    return new Response('Not found', { status: 404, headers: NOT_FOUND_HEADERS })
  }

  return await pagesResponse(target, { shared: access.shared })
}

/**
 * The response for a resolved target.
 *
 * A missing file falls back to the site's own `404.html` when it has one, which
 * is what every static site generator writes and what a reader expects to see
 * instead of the forge's own not-found page. The status stays 404 either way -
 * a custom page served with a 200 is how a broken link becomes a page search
 * engines index.
 */
export async function pagesResponse(target: ResolvedPagesTarget, options: { shared?: boolean } = {}): Promise<Response> {
  const root = siteDirectory(target.repositoryId, target.site.live_sha)
  const file = Bun.file(join(root, target.file))

  if (await file.exists()) {
    return new Response(file, {
      headers: {
        'content-type': contentTypeFor(target.file),
        // `private` unless anybody could have read it. See `siteAccess`.
        'cache-control': `${options.shared ? 'public' : 'private'}, max-age=${pages.maxAge}`,
        // The site is somebody else's markup on its own origin. Nothing about
        // it should be reachable in a frame on the forge, and no browser should
        // second-guess the content type it was given.
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'strict-origin-when-cross-origin',
      },
    })
  }

  const notFound = Bun.file(join(root, '404.html'))

  if (await notFound.exists()) {
    return new Response(notFound, {
      status: 404,
      headers: { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff' },
    })
  }

  return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })
}
