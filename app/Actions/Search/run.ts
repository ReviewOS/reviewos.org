/**
 * Running a search, for whoever is asking.
 *
 * Extracted so the JSON endpoint and the search page cannot drift. They are the
 * same question asked twice - one answers with JSON and one renders it - and
 * two implementations of "which of these may this reader see" is exactly the
 * pair that ends up disagreeing, with only one of them audited.
 *
 * Everything about *why* it works this way is in `visibility.ts` and
 * `documents.ts`. This is the composition.
 */

import { ISSUE_INDEX, PULL_INDEX, REPOSITORY_INDEX } from './documents'
import { freeText, parseQuery, sortFor, valuesFor } from './query'
import { filterToReadable } from './visibility'

export const SEARCHABLE_SCOPES = ['repositories', 'issues', 'pulls'] as const
export type SearchScope = typeof SEARCHABLE_SCOPES[number]

export function isSearchableScope(scope: string): scope is SearchScope {
  return (SEARCHABLE_SCOPES as readonly string[]).includes(scope)
}

export interface SearchOutcome {
  query: string
  scope: string
  page: number
  perPage: number
  /**
   * How many results this reader may see in all, when that is known, and null
   * when it is not.
   *
   * Known only once the walk below reached the end of the index's answer: the
   * index's own `found` counts documents this reader may not see, so it is
   * never reported, and counting the readable ones means reading all of them.
   * It used to be the readable count of one over-fetched window, which was
   * neither the page's size nor the total.
   */
  total: number | null
  /**
   * Whether a next page has something on it. Snake case because the search
   * page reads it under this name, as the JSON endpoint publishes it.
   */
  has_more: boolean
  results: Record<string, unknown>[]
  /** Set when the search engine could not be reached. */
  unavailable?: string
}

export async function runSearch(input: {
  query: string
  scope: string
  viewerId: number | null
  page?: number
  perPage?: number
}): Promise<SearchOutcome> {
  const raw = String(input.query ?? '').trim()
  const scope = input.scope
  const perPage = clamp(Number(input.perPage ?? 20), 1, 50)
  const page = Math.max(1, Number(input.page ?? 1))

  if (!raw)
    return { query: '', scope, page, perPage, total: 0, has_more: false, results: [] }

  const viewerId = input.viewerId

  const { useSearchEngine } = await import('@stacksjs/search-engine')
  const engine: any = useSearchEngine()

  const parsed = parseQuery(raw)

  // Issues and pull requests use separate tables and indexes, including
  // independent primary keys. They share a response shape, but pull documents
  // do not carry the legacy issue-row is_pull_request flag.
  const onPulls = scope === 'pulls'
  const onIssues = scope === 'issues' || onPulls
  const index = onPulls ? PULL_INDEX : (scope === 'issues' ? ISSUE_INDEX : REPOSITORY_INDEX)

  const ask = async (enginePage: number, size: number): Promise<any[]> => {
    const answer = await engine.search(index, {
      query: freeText(parsed) || '*',
      queryBy: onPulls
        ? ['title', 'body', 'author', 'repository', 'head_branch']
        : onIssues
          ? ['title', 'body', 'labels', 'author', 'repository']
          : ['name', 'full_name', 'owner', 'description', 'topics'],
      filter_by: onIssues ? issueFilters(parsed, scope) : filtersFor(parsed),
      sort: onIssues ? issueSort(parsed) : sortClause(parsed),
      perPage: size,
      page: enginePage,
    })

    return (answer?.hits ?? []).map((hit: any) => hit?.document ?? hit).filter(Boolean)
  }

  let walked: ReadablePage<any>
  try {
    // The only thing standing between this reader and a private repository's
    // name. See `visibility.ts`: the index is a candidate generator and the
    // database is the authority. Repositories are filtered on their own id;
    // issues on the repository they live in, because an issue is readable
    // exactly when its repository is.
    walked = await readablePage({
      page,
      perPage,
      fetch: ask,
      readable: documents => filterToReadable(documents, doc => Number(onIssues ? doc.repository_id : doc.id), viewerId),
    })
  }
  catch (error) {
    // A search node that is down is a degraded feature, not a broken page, so
    // this reports rather than throws and the caller decides the status. It
    // must not build a Response here: the page renders this too, and a page
    // that received an HTTP response object would render nothing at all.
    return {
      query: raw,
      scope,
      page,
      perPage,
      total: 0,
      has_more: false,
      results: [],
      unavailable: String((error as Error).message ?? error),
    }
  }

  const visible = walked.results

  return {
    query: raw,
    scope,
    page,
    perPage,
    total: walked.total,
    has_more: walked.hasMore,
    results: visible.map((doc: any) => onIssues
      ? {
          id: Number(doc.id),
          repository: String(doc.repository ?? ''),
          number: Number(doc.number ?? 0),
          title: String(doc.title ?? ''),
          author: String(doc.author ?? ''),
          labels: Array.isArray(doc.labels) ? doc.labels : [],
          state: String(doc.state ?? ''),
          is_pull_request: onPulls || Boolean(doc.is_pull_request),
          comments_count: Number(doc.comments_count ?? 0),
          updated_at: Number(doc.updated_at ?? 0),
        }
      : {
          id: Number(doc.id),
          name: String(doc.name ?? ''),
          full_name: String(doc.full_name ?? ''),
          owner: String(doc.owner ?? ''),
          description: String(doc.description ?? ''),
          topics: Array.isArray(doc.topics) ? doc.topics : [],
          visibility: String(doc.visibility ?? ''),
          stars_count: Number(doc.stars_count ?? 0),
          pushed_at: Number(doc.pushed_at ?? 0),
        }),
  }
}

export interface ReadablePage<T> {
  results: T[]
  hasMore: boolean
  /** The readable total, when the walk reached the end of the index's answer. */
  total: number | null
}

/** The most hits one search will read from the index to fill a page. */
export const SCAN_LIMIT = 1000

/**
 * One page of the hits this reader may see.
 *
 * **Pages are counted in readable hits, not index hits.** Page 2 is the 21st
 * to 40th result *this reader may see*, so the walk starts at the index's first
 * hit and filters its way forward, skipping the readable ones that belong to
 * earlier pages. The previous version asked the index for its page `page` at
 * five times the page size and kept the first `perPage` readable hits, so page
 * 2 began at index hit 100 for a page size of 20: eighty results nobody could
 * reach, on every page boundary.
 *
 * One more readable hit than the page is collected, which is what `hasMore`
 * is - knowing whether there is a next page without counting them all.
 *
 * Bounded by `SCAN_LIMIT` index hits, so a deep page or a reader who can see
 * little of a large index cannot turn one request into a walk of the whole
 * corpus. A page past that bound is empty, and says there is no more.
 *
 * Pure over its two callbacks, so it is tested without a search node.
 */
export async function readablePage<T>(options: {
  page: number
  perPage: number
  /** One page of index hits, `size` long, counting pages from one. */
  fetch: (enginePage: number, size: number) => Promise<T[]>
  /** The hits of these this reader may see, in the order given. */
  readable: (hits: T[]) => Promise<T[]>
  scanLimit?: number
}): Promise<ReadablePage<T>> {
  const perPage = Math.max(1, Math.floor(options.perPage))
  const skip = (Math.max(1, Math.floor(options.page)) - 1) * perPage
  const wanted = skip + perPage + 1
  const scanLimit = options.scanLimit ?? SCAN_LIMIT

  // One size for the whole walk, because the index pages by size: page 3 of
  // 50 is hits 101 to 150 only if pages 1 and 2 were also 50. Sized to what
  // is needed when everything is readable, which is the common case, so most
  // pages cost one request; 250 is the most the search node will return.
  const size = Math.min(250, Math.max(50, wanted))

  let readableSeen = 0
  let scanned = 0
  let exhausted = false
  const results: T[] = []

  for (let enginePage = 1; results.length <= perPage; enginePage += 1) {
    if (scanned >= scanLimit)
      break

    const hits = await options.fetch(enginePage, size)
    scanned += hits.length

    for (const hit of await options.readable(hits)) {
      readableSeen += 1
      if (readableSeen > skip && results.length <= perPage)
        results.push(hit)
    }

    if (hits.length < size) {
      exhausted = true
      break
    }
  }

  return {
    results: results.slice(0, perPage),
    // Only when the next page's first hit was actually seen. A walk stopped
    // by the scan limit would stop at the same place for the next page too,
    // so "there might be more" would be a link to an empty page.
    hasMore: results.length > perPage,
    total: exhausted ? readableSeen : null,
  }
}

function clamp(value: number, low: number, high: number): number {
  if (!Number.isFinite(value))
    return low

  return Math.min(high, Math.max(low, Math.floor(value)))
}

/**
 * The qualifiers that map onto index fields, as a Typesense filter.
 *
 * Only the ones that are columns on the document. `author:` and `label:` belong
 * to issues and pull requests and are ignored here rather than silently
 * matching nothing - a qualifier that quietly does nothing is worse than one
 * that is not supported, because the reader believes the results were filtered.
 *
 * Values are escaped: a qualifier value comes from whatever somebody typed, and
 * a backtick in it would otherwise close the filter expression early.
 */
function filtersFor(parsed: ReturnType<typeof parseQuery>): string | undefined {
  const clauses: string[] = []

  const owner = [...valuesFor(parsed, 'org'), ...valuesFor(parsed, 'owner'), ...valuesFor(parsed, 'user')]
  if (owner.length > 0)
    clauses.push(`owner:=[${owner.map(escape).join(',')}]`)

  const topics = valuesFor(parsed, 'topic')
  if (topics.length > 0)
    clauses.push(`topics:=[${topics.map(escape).join(',')}]`)

  // `is:` carries several unrelated meanings; only the two that are fields here
  // are honoured.
  const is = valuesFor(parsed, 'is')
  if (is.includes('fork'))
    clauses.push('is_fork:=true')
  if (is.includes('archived'))
    clauses.push('is_archived:=true')

  const notIs = valuesFor(parsed, 'is', true)
  if (notIs.includes('fork'))
    clauses.push('is_fork:=false')
  if (notIs.includes('archived'))
    clauses.push('is_archived:=false')

  return clauses.length > 0 ? clauses.join(' && ') : undefined
}

function escape(value: string): string {
  return `\`${String(value).replace(/`/g, '')}\``
}

/**
 * How the results are ordered.
 *
 * "Recently active first" is the default a forge wants: a repository pushed to
 * this morning is almost always a better answer than one that matched slightly
 * better and has been still for three years. Relevance still decides ties,
 * because Typesense sorts by text match before anything listed here.
 */
function sortClause(parsed: ReturnType<typeof parseQuery>): string | undefined {
  const { field, direction } = sortFor(parsed)

  switch (field) {
    case 'stars':
      return `stars_count:${direction}`
    case 'newest':
      return 'pushed_at:desc'
    case 'oldest':
      return 'pushed_at:asc'
    case 'updated':
      return `updated_at:${direction}`
    case 'best':
    default:
      // Recent activity as the tiebreaker behind relevance.
      return 'pushed_at:desc'
  }
}

/**
 * The qualifiers people already know, for issues and pull requests.
 *
 * `is:open`, `is:closed`, `author:`, `label:` - the ones every forge uses, and
 * the reason the document denormalizes author and labels rather than storing
 * ids. Resolving a handle to an id at query time would be one query; doing it
 * for every hit afterwards would be one per result.
 *
 * The scope itself is a filter: `pulls` and `issues` are the same rows, split
 * by `is_pull_request`. That is what the tabs mean.
 */
function issueFilters(parsed: ReturnType<typeof parseQuery>, scope: string): string | undefined {
  // Two corpora now, so the scope is the index rather than a filter. Issues
  // still exclude anything flagged as a pull request, for a database that
  // predates the split and set the column.
  const clauses: string[] = scope === 'pulls' ? [] : ['is_pull_request:=false']

  const is = valuesFor(parsed, 'is')
  const state = valuesFor(parsed, 'state')
  const wanted = [...is, ...state].filter(value => value === 'open' || value === 'closed' || value === 'merged')

  // `is:merged` is a pull request that closed as merged; the row records it as
  // a state, so it needs no special case beyond being allowed through.
  if (wanted.length > 0)
    clauses.push(`state:=[${wanted.map(escape).join(',')}]`)

  const authors = valuesFor(parsed, 'author')
  if (authors.length > 0)
    clauses.push(`author:=[${authors.map(escape).join(',')}]`)

  const labels = valuesFor(parsed, 'label')
  if (labels.length > 0)
    clauses.push(`labels:=[${labels.map(escape).join(',')}]`)

  const notLabels = valuesFor(parsed, 'label', true)
  if (notLabels.length > 0)
    clauses.push(`labels:!=[${notLabels.map(escape).join(',')}]`)

  return clauses.length > 0 ? clauses.join(' && ') : undefined
}

/** Most recently updated first, which is what an issue list means by "active". */
function issueSort(parsed: ReturnType<typeof parseQuery>): string | undefined {
  const { field, direction } = sortFor(parsed)

  switch (field) {
    case 'newest':
      return 'created_at:desc'
    case 'oldest':
      return 'created_at:asc'
    case 'comments':
      return `comments_count:${direction}`
    case 'updated':
    case 'best':
    default:
      return 'updated_at:desc'
  }
}
