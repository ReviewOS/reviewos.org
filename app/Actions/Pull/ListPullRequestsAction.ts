import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { decodeCursor, pageSize, toPage } from '../../Api/cursor'
import { apiError } from '../../Api/errors'
import { conditional, etagFrom } from '../../Api/etag'
import { pick, readFields, withRequired } from '../../Api/fields'
import { authorizeRepository } from '../Repo/authorize'

/**
 * The pull requests in a repository.
 *
 * Written because the CLI needed it and it did not exist, which is the rule
 * this phase set for itself: an endpoint the client needs gets built rather
 * than worked around, and that is what keeps parity honest instead of
 * aspirational. Listing was reachable only by rendering a page.
 *
 * Uses the phase's own primitives rather than reinventing three of them:
 * `cursor` for paging, `etag` for a cheap repeat, `fields` for a caller that
 * only wants numbers and titles.
 */
export default new Action({
  name: 'ListPullRequests',
  description: 'List the pull requests in a repository',
  method: 'GET',

  validations: {
    owner: { rule: schema.string() },
    repo: { rule: schema.string() },
    state: { rule: schema.enum(['open', 'closed', 'merged', 'all']) },
    author: { rule: schema.string() },
    base: { rule: schema.string() },
    per_page: { rule: schema.number() },
    cursor: { rule: schema.string() },
    fields: { rule: schema.string() },
  },

  async handle(request: RequestInstance) {
    const auth = await authorizeRepository(request, 'repository:read')
    if (!auth.ok)
      return response.json({ error: auth.error }, auth.status)

    const { repository } = auth.context

    const state = String(request.get('state') ?? 'open')
    if (!['open', 'closed', 'merged', 'all'].includes(state)) {
      return apiError('invalid_field', 'Unknown state', {
        field: 'state',
        fix: 'Use open, closed, merged, or all.',
      })
    }

    const size = pageSize(request.get('per_page'))
    const after = decodeCursor(request.get('cursor'))

    if (request.get('cursor') && !after) {
      return apiError('invalid_field', 'That cursor is not one of ours', {
        field: 'cursor',
        fix: 'Pass the `next` value from a previous page, or omit it to start at the beginning.',
      })
    }

    /*
     * The tag is computed from the newest row and the count, both cheap.
     *
     * Not from the rendered body: hashing the response saves the transfer and
     * none of the work, and building this page means a second query for the
     * authors. The pair moves whenever anything in the list changes - a new
     * pull request bumps the count, an edit bumps the newest `updated_at` -
     * which is exactly the property a tag needs.
     */
    const summary = await db
      .selectFrom('pull_requests')
      .select([
        db.fn.count('id').as('count'),
        db.fn.max('updated_at').as('newest'),
      ])
      .where('repository_id', '=', repository.id)
      .executeTakeFirst()

    const tag = etagFrom([
      'pulls',
      repository.id,
      state,
      String(request.get('author') ?? ''),
      String(request.get('base') ?? ''),
      String(request.get('cursor') ?? ''),
      size,
      // An aggregate select is named by its aliases rather than by the table,
      // so these arrive unknown-valued and are read out here.
      Number(summary?.count ?? 0),
      String(summary?.newest ?? ''),
    ])

    return await conditional(request, tag, async () => {
      const base = String(request.get('base') ?? '').trim()
      const author = String(request.get('author') ?? '').trim().toLowerCase()

      // An unknown handle is an empty list, not an error. A caller filtering
      // by somebody who left should get "none" rather than a 422 it has to
      // special-case.
      const authorId = author
        ? Number((await db
            .selectFrom('users')
            .select(['id'])
            .where('handle', '=', author)
            .executeTakeFirst())?.id ?? 0)
        : null

      // The columns `shape` reads and nothing else. `selectAll` carried every
      // body on the page, and the page never shows one.
      const scope = () => {
        let query = db
          .selectFrom('pull_requests')
          .select(LIST_COLUMNS)
          .where('repository_id', '=', repository.id)

        if (state !== 'all')
          query = query.where('state', '=', state as any)

        if (base)
          query = query.where('base_branch', '=', base)

        if (authorId !== null)
          query = query.where('author_id', '=', authorId)

        return query
      }

      /*
       * The page boundary in SQL, as two segments.
       *
       * This used to read every pull request in the repository, bodies and all,
       * then filter by cursor and slice in memory - so page forty of a mirror
       * with fifty thousand pull requests cost fifty thousand rows, and so did
       * page one. The boundary is `created_at < v OR (created_at = v AND id < i)`,
       * and the builder cannot write the `OR`, so it is split along it the way
       * the issue list does: the rest of the cursor's own timestamp first, then
       * everything older. Newest first, then by id: `created_at` alone is not a
       * total order, and two pull requests opened in the same millisecond would
       * straddle a page boundary with one never returned.
       */
      const want = size + 1
      const rows: any[] = []

      if (!after) {
        rows.push(...await scope()
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(want)
          .execute())
      }
      else {
        rows.push(...await scope()
          .where('created_at', '=', after.value)
          .where('id', '<', after.id)
          .orderBy('id', 'desc')
          .limit(want)
          .execute())

        if (rows.length < want) {
          rows.push(...await scope()
            .where('created_at', '<', after.value)
            .orderBy('created_at', 'desc')
            .orderBy('id', 'desc')
            .limit(want - rows.length)
            .execute())
        }
      }

      const page = toPage(rows, size, row => ({
        value: timestampOf(row.created_at),
        id: Number(row.id),
      }))

      const authors = await authorsFor(page.items.map(row => Number(row.author_id)))
      const fields = withRequired(readFields(request.get('fields')), ['number'])

      return response.json({
        pull_requests: page.items.map(row => pick(shape(row, authors), fields)),
        // Null on the last page rather than a cursor that returns nothing: a
        // client that has to make one more request to discover it finished is
        // a client polling an empty page forever. `toPage` decides it, because
        // it is the thing that knows whether a row was held back.
        next: page.nextCursor,
      })
    })
  },
})

/** Every column `shape` reads, and the two the cursor is built from. */
const LIST_COLUMNS = [
  'id',
  'number',
  'title',
  'state',
  'draft',
  'author_id',
  'external_author',
  'base_branch',
  'head_branch',
  'head_sha',
  'additions',
  'deletions',
  'changed_files',
  'stack_parent_id',
  'created_at',
  'updated_at',
] as const

/**
 * A timestamp as a cursor carries it.
 *
 * Drivers hand these back as `Date` more often than not, and `String(date)` is
 * a human-readable spelling the database will not compare against. ISO is the
 * one that survives the round trip - the same rule the issue list's cursors use.
 */
function timestampOf(value: unknown): string {
  if (value instanceof Date)
    return value.toISOString()

  return String(value ?? '')
}

/** The handles for these author ids, in one query. */
async function authorsFor(ids: number[]): Promise<Map<number, string>> {
  const wanted = [...new Set(ids.filter(id => Number.isInteger(id) && id > 0))]
  if (wanted.length === 0)
    return new Map()

  const rows = await db
    .selectFrom('users')
    .select(['id', 'handle'])
    .where('id', 'in', wanted)
    .execute()

  return new Map(rows.map(row => [Number(row.id), String(row.handle)]))
}

/** One pull request, as the list reports it. */
function shape(row: any, authors: Map<number, string>): Record<string, unknown> {
  return {
    number: Number(row.number),
    title: String(row.title ?? ''),
    state: String(row.state ?? ''),
    draft: Boolean(row.draft),
    author: authors.get(Number(row.author_id)) ?? (row.external_author ? String(row.external_author) : null),
    base_branch: String(row.base_branch ?? ''),
    head_branch: String(row.head_branch ?? ''),
    head_sha: String(row.head_sha ?? ''),
    additions: Number(row.additions ?? 0),
    deletions: Number(row.deletions ?? 0),
    changed_files: Number(row.changed_files ?? 0),
    // Present so a caller can build `pr checkout` and the stack view without a
    // second request per row.
    stack_parent: row.stack_parent_id ? Number(row.stack_parent_id) : null,
    created_at: row.created_at ? String(row.created_at) : null,
    updated_at: row.updated_at ? String(row.updated_at) : null,
  }
}
