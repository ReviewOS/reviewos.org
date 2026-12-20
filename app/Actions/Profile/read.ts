/**
 * What a profile page shows: somebody's repositories, and the page they wrote
 * about themselves.
 *
 * The view used to do all of this inline - one query, thirty rows, no filter,
 * no paging - and an owner with a hundred and fourteen repositories got a flat
 * list of thirty of them in an order nobody chose. The order was the tell:
 * `updated_at` is null on every repository that has been pushed to but never
 * edited through the product, so `ORDER BY updated_at DESC` sorted the whole
 * page by nothing at all.
 *
 * Rules in a template cannot be tested, so they are here, and the pure parts -
 * paging arithmetic, the search pattern - are separated from the queries so
 * they can be tested without a database.
 */

import { raw } from 'bun-query-builder'
import { db } from '@stacksjs/database'
import { listTree, readBlob } from '../Browse/load'
import { primaryLanguages } from '../Explore/explore'
import { renderMarkdownHighlighted } from '../Markdown/render'
import { repositoryForView } from '../Repo/forView'
import { readableRepositoryIds } from '../Search/visibility'

/** Public memberships on a profile; the owner also sees their private memberships. */
export async function profileOrganizations(userId: number, viewerId: number | null) {
  let memberships = db.selectFrom('org_members')
    .innerJoin('organizations', 'organizations.id', '=', 'org_members.organization_id')
    .select(['organizations.handle', 'organizations.name', 'organizations.avatar_url', 'org_members.is_public'])
    .where('org_members.user_id', '=', userId).whereNotNull('org_members.joined_at')
  if (viewerId !== userId) memberships = memberships.where('org_members.is_public', '=', true)
  const rows = await memberships.orderBy('organizations.handle', 'asc').execute()
  return rows.map(row => ({
    handle: String(row.handle), name: String(row.name || row.handle),
    avatarUrl: String(row.avatar_url ?? ''), isPublic: Boolean(row.is_public),
    initial: String(row.name || row.handle).charAt(0).toUpperCase(),
  }))
}

/** One repository, as a profile card needs it. */
export interface ProfileRepository {
  name: string
  description: string
  isPrivate: boolean
  isFork: boolean
  isArchived: boolean
  isTemplate: boolean
  stars: number
  forks: number
  /** What most of it is written in, or null where nobody has measured it. */
  language: string | null
  /** When it last did something: pushed, else edited, else created. May be null. */
  activeAt: string | null
}

export interface ProfileRepositories {
  rows: ProfileRepository[]
  /** Everything this reader may see, before the search box narrowed it. */
  total: number
  /** What the search box left. Equal to `total` when nothing was typed. */
  matched: number
  page: number
  pages: number
  perPage: number
  query: string
}

/**
 * How many repositories one page of a profile carries.
 *
 * Twenty-four rather than the thirty this used to cut off at, because they now
 * arrive as a two-column grid and an even number does not leave a card alone on
 * the last row.
 */
export const REPOSITORIES_PER_PAGE = 24

/** How many pages `matched` rows make. Always at least one, so an empty profile still has a page 1. */
export function pageCount(matched: number, perPage: number = REPOSITORIES_PER_PAGE): number {
  if (perPage <= 0)
    return 1

  return Math.max(1, Math.ceil(Math.max(0, matched) / perPage))
}

/** The page actually being shown: whatever was asked for, held inside the range that exists. */
export function clampPage(asked: unknown, pages: number): number {
  const wanted = Math.trunc(Number(asked))

  if (!Number.isFinite(wanted) || wanted < 1)
    return 1

  return Math.min(wanted, Math.max(1, pages))
}

/**
 * A search box's text as a `LIKE` pattern.
 *
 * `%` and `_` are wildcards, so somebody searching for `bun_queue` would
 * otherwise match `bun-queue` too - and a search that quietly means something
 * else than what was typed is worse than one that finds nothing. Escaped with
 * a backslash, which is the default escape character in Postgres, SQLite and
 * MySQL alike.
 *
 * Lowercased here because the comparison is against `LOWER(name)`: repository
 * names carry capitals (`GitHarbor`) and nobody types them.
 */
export function searchPattern(query: string): string {
  const escaped = String(query ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\\%_]/g, match => `\\${match}`)

  return `%${escaped}%`
}

export interface RepositoryQuery {
  ownerId: number
  ownerType: 'user' | 'organization'
  /** Whether this reader may see the owner's private repositories. */
  includePrivate: boolean
  /**
   * Who is reading, to add the non-public repositories they may read.
   *
   * For an organization's page. `includePrivate` is "this is my own profile",
   * which an organization never is, so its members saw only its public
   * repositories on its own page - including the owners who administer every
   * one of them. With a reader named, each private or internal repository is
   * asked the same `canOnRepository` question its own URL asks, in one batch.
   */
  readerId?: number | null
  query?: string
  page?: unknown
  perPage?: number
}

/**
 * The owner's repositories, filtered, ordered and cut into one page.
 *
 * Ordered by when the repository last did something rather than by when its row
 * was last written: `pushed_at` first, then `updated_at`, then `created_at`, and
 * never-pushed repositories sink rather than float. That needs one raw fragment
 * because the three columns do not share a type - `pushed_at` is a string,
 * `updated_at` a timestamp - so `COALESCE` over them is a Postgres type error,
 * and `NULLS LAST` is not portable to MySQL. `(pushed_at IS NULL) ASC` is, and
 * says the same thing.
 */
export async function ownerRepositories(input: RepositoryQuery): Promise<ProfileRepositories> {
  const perPage = input.perPage && input.perPage > 0 ? input.perPage : REPOSITORIES_PER_PAGE
  const query = String(input.query ?? '').trim()

  const readable = input.includePrivate ? [] : await readableRestricted(input)

  const scope = () => {
    let builder = db
      .selectFrom('repositories')
      .where('owner_type', '=', input.ownerType)
      .where('owner_id', '=', input.ownerId)

    // Not bound: the ids are integers `readableRestricted` read from this
    // table and checked, and a raw fragment's bound values are dropped on
    // Postgres - see `ListIssuesAction`.
    if (!input.includePrivate && readable.length > 0)
      builder = builder.whereRaw(raw(`(visibility = 'public' OR id IN (${readable.join(', ')}))`))
    else if (!input.includePrivate)
      builder = builder.where('visibility', '=', 'public')

    return builder
  }

  const narrowed = () => {
    const builder = scope()

    if (!query)
      return builder

    // Both halves, because a repository is as often remembered by what it does
    // as by what it is called.
    const pattern = searchPattern(query)

    return builder.whereRaw(raw`(LOWER(name) LIKE ${pattern} OR LOWER(COALESCE(description, '')) LIKE ${pattern})`)
  }

  // Counted by reading ids rather than by an aggregate, which is how the rest of
  // this codebase counts (see `app/Actions/Org/read.ts`). A profile's repository
  // list is a few hundred rows at the outside.
  const [everything, matching]: [any[], any[]] = await Promise.all([
    scope().select(['id']).execute(),
    query ? narrowed().select(['id']).execute() : Promise.resolve([] as any[]),
  ])

  const total = everything.length
  const matched = query ? matching.length : total
  const pages = pageCount(matched, perPage)
  const page = clampPage(input.page, pages)

  const rows: any[] = await narrowed()
    .select(['id', 'name', 'description', 'visibility', 'stars_count', 'forks_count', 'is_fork', 'is_archived', 'is_template', 'pushed_at', 'updated_at', 'created_at'])
    .orderByRaw(raw`(pushed_at IS NULL) ASC, pushed_at DESC, updated_at DESC, created_at DESC`)
    .limit(perPage)
    .offset((page - 1) * perPage)
    .execute()

  // One query for the whole page rather than one per card, and the same read
  // the explore screen uses - so a repository cannot be called TypeScript on one
  // page and nothing on the other.
  const languages = await primaryLanguages(rows.map(row => Number(row.id)))

  return {
    rows: rows.map(row => ({
      name: String(row.name),
      description: String(row.description ?? ''),
      isPrivate: String(row.visibility) !== 'public',
      isFork: Boolean(row.is_fork),
      isArchived: Boolean(row.is_archived),
      isTemplate: Boolean(row.is_template),
      stars: Number(row.stars_count ?? 0) || 0,
      forks: Number(row.forks_count ?? 0) || 0,
      language: languages.get(Number(row.id)) ?? null,
      activeAt: lastActive(row),
    })),
    total,
    matched,
    page,
    pages,
    perPage,
    query,
  }
}

/** The owner's non-public repositories this reader may read, as checked ids. */
async function readableRestricted(input: RepositoryQuery): Promise<number[]> {
  const readerId = Number(input.readerId ?? 0)
  if (!Number.isSafeInteger(readerId) || readerId <= 0)
    return []

  const restricted: any[] = await db
    .selectFrom('repositories')
    .select(['id'])
    .where('owner_type', '=', input.ownerType)
    .where('owner_id', '=', input.ownerId)
    .where('visibility', '!=', 'public')
    .execute()

  if (restricted.length === 0)
    return []

  const allowed = await readableRepositoryIds(restricted.map(row => Number(row.id)), readerId)

  return [...allowed].filter(id => Number.isSafeInteger(id) && id > 0).sort((a, b) => a - b)
}

/** When a repository row last did anything, in the order that means something. */
function lastActive(row: any): string | null {
  const candidate = row.pushed_at ?? row.updated_at ?? row.created_at
  if (!candidate)
    return null

  const at = new Date(String(candidate))

  return Number.isNaN(at.getTime()) ? null : at.toISOString()
}

/**
 * The file an owner's profile page is written in.
 *
 * **`{handle}/.profile`, at `profile/README.md`.** One repository, one name,
 * for a person and an organization alike, and it carries nobody else's brand:
 * this is a forge, not a mirror of one, and the repository holding your page
 * should be called what it is.
 *
 * A dotted name is what every forge with this feature uses and it took a change
 * in `app/Actions/Git/storage.ts` to allow one here - see `isSafeSegment` for
 * why the old rule refused it and why refusing it was not buying anything.
 *
 * So one rule covers both kinds of owner, which is the same choice the profile
 * route itself makes: **the repository named after the handle**, and inside it
 * `profile/README.md` before `README.md`. The `profile/` file is what an
 * organization writes - `stacks/stacks` is the framework, and its own README
 * belongs to the framework rather than to the organization page - while a
 * person whose namesake repository *is* their profile gets the shorter path
 * that GitHub taught them.
 *
 * Read through `repositoryForView`, so a private namesake repository is not a
 * way to publish a profile page to people who may not see it.
 */
export const PROFILE_README_PATHS = ['profile/README.md', 'README.md'] as const

/**
 * The repositories a profile page may be written in, in the order they are read.
 *
 * An organization's `.github`, mirrored here as `github`, comes first: it is
 * where the upstream organization already keeps the page, and where a mirror
 * will keep it current without anybody copying anything. The repository named
 * after the handle is the native place to write one on an instance that mirrors
 * nothing.
 */
export function profileRepositoriesFor(handle: string, isOrganization: boolean): string[] {
  const owner = String(handle ?? '').toLowerCase()

  /*
   * `.profile` first, then the two places somebody arriving from elsewhere
   * already has one: a mirrored `.github`, which is where GitHub keeps an
   * organization's page, and the repository named after the handle, which is
   * where it keeps a person's. Compatibility rather than recommendation - the
   * name this forge asks for is the first one.
   */
  /*
   * `github` without the dot is the same repository under the name an import
   * gave it. `isSafeSegment` refused a leading dot until this feature needed
   * one, so every `.github` mirrored before that landed here as `github` - and
   * the page that was supposed to read it looked for a name the instance could
   * not have stored. It is read for `profile/README.md` only, which is not a
   * path an ordinary repository called `github` carries.
   */
  return isOrganization ? ['.profile', '.github', 'github', owner] : ['.profile', owner]
}

/**
 * Which file to read, in the repository being read.
 *
 * A repository called `.profile` holds one thing, so the page is its `README.md`
 * and `.profile/profile/README.md` would be saying it twice. `profile/README.md`
 * is read there too, because that is the path somebody copying an existing
 * profile across will already have.
 *
 * In the repository named after the handle the two differ, and the difference
 * matters: `stacks/stacks` is a framework and its README is the framework's, so
 * an organization is read from `profile/README.md` only - rendering a project's
 * install instructions under a heading that says who these people are is
 * exactly what a separate profile repository exists to avoid. A person's
 * namesake repository *is* their profile, so its `README.md` counts.
 */
export function readmePathsIn(repository: string, isOrganization: boolean): readonly string[] {
  const name = String(repository ?? '')

  if (name === '.profile')
    return ['README.md', 'profile/README.md']

  if (name === '.github' || name === 'github')
    return ['profile/README.md']

  return isOrganization ? ['profile/README.md'] : PROFILE_README_PATHS
}

export interface ProfileReadme {
  html: string
  /** Where it came from, so the page can link to the file itself. */
  repository: string
  path: string
}

export async function profileReadme(handle: string, isOrganization: boolean, cookies?: unknown): Promise<ProfileReadme | null> {
  const owner = String(handle ?? '').toLowerCase()
  if (!owner)
    return null

  for (const repository of profileRepositoriesFor(owner, isOrganization)) {
    const access = await repositoryForView(owner, repository, cookies as any)
    const diskPath = String(access?.diskPath ?? '')

    if (!access?.repository || !diskPath)
      continue

    for (const ref of refsToRead((access.repository as any).default_branch)) {
      for (const path of readmePathsIn(repository, isOrganization)) {
        const found = await readReadme(diskPath, ref, path)

        if (!found)
          continue

        // Rendered here rather than in the template: `@markdown` runs before
        // interpolation, so it would render the literal token and drop the file's
        // text into the page untouched - and this file is written by whoever owns
        // the handle. `renderMarkdownHighlighted` is where the sanitising lives.
        return {
          // `ref` and `directory` are what let a profile README show its own
          // images: a relative reference is relative to the file, and a browser
          // resolves it against the profile's URL instead. See
          // `app/Actions/Markdown/urls.ts`.
          html: await renderMarkdownHighlighted(found.text, {
            owner,
            repository,
            ref,
            directory: found.path.split('/').slice(0, -1).join('/'),
          }),
          repository,
          path: found.path,
        }
      }
    }
  }

  return null
}

/**
 * The refs to look in, in order.
 *
 * The branch the row records, then `HEAD` - because the row and the repository
 * disagree more often than anything here would suggest. A mirror is created
 * with `main` and fetches an upstream whose branch is `master`; an import
 * records nothing at all; a default branch is renamed on the remote and the
 * row keeps yesterday's name. In every one of those the file is right there
 * under `HEAD` and the page said the owner had never written one.
 *
 * `HEAD` is not a second guess at the branch - it is what the repository
 * itself says its default is, which is the answer the row was trying to cache.
 */
export function refsToRead(defaultBranch: unknown): string[] {
  const declared = String(defaultBranch ?? '').trim()

  return declared && declared !== 'HEAD' ? [declared, 'HEAD'] : ['HEAD']
}

/**
 * One README, read at a path that may not be spelled the way this asks for it.
 *
 * The exact path first, which is what the convention documents and what almost
 * every repository has. Failing that, the directory is listed and the name
 * matched without case: `readme.md` and `Readme.md` are what people commit,
 * git is case-sensitive on the server whatever their laptop did, and a profile
 * page that renders nothing because of a capital letter is indistinguishable
 * from one nobody wrote.
 *
 * The listing is one `ls-tree` of a single directory, and only on the path
 * that was about to give up - so the ordinary case still costs exactly what it
 * did before.
 */
export async function readReadme(
  diskPath: string,
  ref: string,
  path: string,
): Promise<{ path: string, text: string } | null> {
  const exact = await readBlob(diskPath, ref, path)

  if (usableBlob(exact))
    return { path, text: String(exact.text) }

  const cut = path.lastIndexOf('/')
  const directory = cut < 0 ? '' : path.slice(0, cut)
  const wanted = (cut < 0 ? path : path.slice(cut + 1)).toLowerCase()

  const listing = await listTree(diskPath, ref, directory)

  if (!listing.ok)
    return null

  const entry = listing.entries.find(row => row.type === 'blob' && String(row.name).toLowerCase() === wanted)

  if (!entry || entry.name === path.slice(cut + 1))
    return null

  const actual = directory ? `${directory}/${entry.name}` : entry.name
  const blob = await readBlob(diskPath, ref, actual)

  return usableBlob(blob) ? { path: actual, text: String(blob.text) } : null
}

/** Readable text, rather than a missing file, a binary, or something too large to show. */
function usableBlob(blob: { ok: boolean, binary: boolean, tooLarge: boolean, text: string | null }): boolean {
  return blob.ok && !blob.binary && !blob.tooLarge && Boolean(blob.text)
}

export interface ContributionCounts {
  pullRequests: number
  reviews: number
  issues: number
}

/**
 * The three counts on a profile: pull requests opened, reviews, issues opened.
 *
 * Counted by the database, for the three verbs shown and nothing else. To
 * anybody but the account itself, an event counts when it was public when it
 * happened *and* its repository is still public now. `is_public` is frozen at
 * write time, so a repository made private kept adding to its contributors'
 * public totals - a smaller leak than the feed's titles, which
 * `profileFeed` already stopped, but the same one: it says how much somebody
 * did somewhere they are no longer allowed to say they were. An event with no
 * repository has nothing to re-check.
 */
export async function contributionCounts(actorId: number, own: boolean): Promise<ContributionCounts> {
  let query = db
    .selectFrom('activity_events')
    .leftJoin('repositories', 'repositories.id', '=', 'activity_events.repository_id')
    .select(['activity_events.verb as verb', db.fn.count('activity_events.id').as('times')])
    .where('activity_events.actor_id', '=', actorId)
    .where('activity_events.verb', 'in', ['opened_pull_request', 'reviewed', 'opened_issue'])

  if (!own) {
    query = query
      .where('activity_events.is_public', '=', true)
      .whereGroup((group: any) => group
        .whereNull('activity_events.repository_id')
        .orWhere('repositories.visibility', '=', 'public'))
  }

  const rows: any[] = await query.groupBy('activity_events.verb').execute()
  const timesFor = (verb: string): number => Number(rows.find(row => String(row.verb) === verb)?.times) || 0

  return {
    pullRequests: timesFor('opened_pull_request'),
    reviews: timesFor('reviewed'),
    issues: timesFor('opened_issue'),
  }
}
