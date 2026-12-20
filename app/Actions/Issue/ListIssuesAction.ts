import type { KeysetSegment } from './listing'
import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { raw } from 'bun-query-builder'
import { authorizeRepository } from '../Repo/authorize'
import {
  encodeCursor,
  keysetPlan,
  MATCH_LIMIT,
  NONE,
  nextCursor,
  parseIssueQuery,
  SORT_COLUMNS,
  SORT_VALUE_TYPES,
  statesFor,
} from './listing'

/**
 * List a repository's issues.
 *
 * What a query means, and where the next page starts, is in `./listing` and
 * tested there. This assembles the query and hands back the rows.
 *
 * Pull requests are excluded. They share the numbering sequence and the table,
 * but a list of issues that quietly includes them is a list nobody asked for.
 *
 * **Everything here is an `AND` of single-column predicates, deliberately.** The
 * query builder ignores the expression-callback form of `where` outright -
 * `where(eb => ...)` returns the builder unchanged, so a filter written that way
 * silently matches everything - and its raw-fragment form drops bound values on
 * Postgres. A filter that quietly fails open is worse than one that is not
 * offered. So the relation filters are raw `EXISTS` fragments that carry no
 * bound values at all - only integer ids resolved here - and the text search,
 * which is already capped at `MATCH_LIMIT`, stays a plain `whereIn`.
 *
 * Paging follows the same rule rather than working around it. A keyset boundary
 * over a column that ties is `col < v OR (col = v AND id < i)`, and the `OR` is
 * exactly what cannot be written - so `keysetPlan` splits it along the `OR` into
 * segments that are each an `AND`, and they run in order until the page is full.
 * One query when the page falls inside a segment, two when it straddles a
 * boundary, and the same rows in the same order either way.
 */
export default new Action({
  name: 'ListIssues',
  description: 'List the issues on a repository',
  method: 'GET',

  /*
   * Declared here so the reference lists them and the validator enforces them
   * from the same object. `owner` plus one of `repo` or `repository` addresses
   * every repository-scoped endpoint - see `authorizeRepository` - and a caller
   * who forgets one should be told which field is missing rather than shown a
   * 404 that reads as "no such repository".
   */
  validations: {
    owner: { rule: schema.string().required() },
    repo: { rule: schema.string() },
    repository: { rule: schema.string() },
    state: { rule: schema.enum(['open', 'closed', 'all']) },
    sort: { rule: schema.enum(['created', 'updated', 'comments']) },
    direction: { rule: schema.enum(['asc', 'desc']) },
    labels: { rule: schema.string() },
    label: { rule: schema.string() },
    assignee: { rule: schema.string() },
    author: { rule: schema.string() },
    milestone: { rule: schema.string() },
    q: { rule: schema.string() },
    search: { rule: schema.string() },
    limit: { rule: schema.number() },
    cursor: { rule: schema.string() },
  },

  responses: {
    200: { description: 'A page of issues, and the cursor for the next. `next` is null on the last page rather than a cursor that returns nothing.' },
    404: { description: 'No such repository or issue, or none this caller may see. A private repository answers this rather than 403, because a 403 confirms it exists.' },
  },

  async handle(request: RequestInstance) {
    const auth = await authorizeRepository(request, 'repository:read')
    if (!auth.ok)
      return response.json({ error: auth.error }, auth.status)

    const { repository } = auth.context
    const query = parseIssueQuery(request.all?.() ?? {})
    const empty = () => response.json({ issues: [], next: null })

    // The filters, applied to a fresh builder each time. A segment is its own
    // query, so it needs its own copy: this builder appends clauses to a string
    // in call order rather than composing them, and reusing one across two
    // segments would stack the second segment's boundary on top of the first's.
    const filters: Array<(builder: any) => any> = []
    const scope = (): any => {
      let builder = db
        .selectFrom('issues')
        .where('issues.repository_id', '=', repository.id)
        .where('issues.is_pull_request', '=', false)

      for (const filter of filters)
        builder = filter(builder)

      return builder
    }

    const states = statesFor(query.state)
    if (states)
      filters.push(builder => builder.where('issues.state', 'in', states))

    if (query.author) {
      const author = await db
        .selectFrom('users')
        .select(['id'])
        .where('handle', '=', query.author)
        .executeTakeFirst()

      // An author who does not exist matches nothing rather than being ignored:
      // silently widening a filter shows people the rows they filtered out.
      if (!author)
        return empty()

      filters.push(builder => builder.where('issues.author_id', '=', Number(author.id)))
    }

    /*
     * Assignee and label filters are correlated `EXISTS` subqueries.
     *
     * They were resolved to ids first and applied as `whereIn` / `whereNotIn`:
     * `assignee=none` read the id of every assigned issue in the repository
     * and bound each one as a parameter, and a label did the same for every
     * issue carrying it. On a large repository that is tens of thousands of
     * parameters in one statement - past Postgres' 65,535 limit, at which
     * point the list fails outright - and a list of ids shipped to the
     * database only to be compared with the table it came from.
     *
     * Raw fragments, because the correlation to the outer `issues.id` is a
     * column rather than a value, which the builder's `whereExists` (a
     * standalone subquery) cannot express, and because a raw fragment's bound
     * values are dropped on Postgres. So nothing here is bound: the only values
     * are integer ids this handler resolved itself and checked to be integers,
     * and the identifiers are unquoted, which both engines read the same way.
     */
    if (query.assignee === NONE) {
      filters.push(builder => builder.whereRaw(raw(
        `NOT EXISTS (SELECT 1 FROM issue_assignees WHERE issue_assignees.issue_id = issues.id)`,
      )))
    }
    else if (query.assignee) {
      const assignee = await db
        .selectFrom('users')
        .select(['id'])
        .where('handle', '=', query.assignee)
        .executeTakeFirst()

      const assigneeId = Number(assignee?.id)
      if (!assignee || !Number.isSafeInteger(assigneeId))
        return empty()

      filters.push(builder => builder.whereRaw(raw(
        `EXISTS (SELECT 1 FROM issue_assignees WHERE issue_assignees.issue_id = issues.id AND issue_assignees.user_id = ${assigneeId})`,
      )))
    }

    if (query.milestone === NONE) {
      filters.push(builder => builder.whereNull('issues.milestone_id'))
    }
    else if (query.milestone) {
      const milestone = await db
        .selectFrom('milestones')
        .select(['id'])
        .where('repository_id', '=', repository.id)
        .where('title', '=', query.milestone)
        .executeTakeFirst()

      if (!milestone)
        return empty()

      filters.push(builder => builder.where('issues.milestone_id', '=', Number(milestone.id)))
    }

    // Every named label has to be present, not any of them: "bug and
    // regression" is the question somebody naming two is asking. One `EXISTS`
    // per label is what makes it an AND.
    if (query.labels.length > 0) {
      const names = [...new Set(query.labels)]
      const known: any[] = await db
        .selectFrom('repository_labels')
        .select(['id', 'name'])
        .where('repository_id', '=', repository.id)
        .where('name', 'in', names)
        .execute()

      for (const name of names) {
        const ids = known
          .filter(row => String(row.name) === name)
          .map(row => Number(row.id))
          .filter(id => Number.isSafeInteger(id))

        // A label this repository does not have matches nothing rather than
        // being ignored, for the same reason an unknown author does.
        if (ids.length === 0)
          return empty()

        filters.push(builder => builder.whereRaw(raw(
          `EXISTS (SELECT 1 FROM issue_labels WHERE issue_labels.issue_id = issues.id AND issue_labels.label_id IN (${ids.join(', ')}))`,
        )))
      }
    }

    if (query.search) {
      // Title and body are two columns, so matching either is an `OR`, and an
      // `OR` at this level would have to be grouped or it would swallow every
      // filter above it. Resolved as ids instead. Full-text search is phase 6's
      // job; this is the substring match people expect from a list box.
      const pattern = `%${query.search.replace(/[\\%_]/g, character => `\\${character}`)}%`
      // `limit` last, and never before a `where`. This builder appends clauses
      // in call order rather than composing them, so a `where` added after a
      // `limit` lands after `LIMIT` in the SQL and Postgres rejects the whole
      // statement.
      const scoped = (column: 'title' | 'body') => db
        .selectFrom('issues')
        .select(['id'])
        .where('repository_id', '=', repository.id)
        .where('is_pull_request', '=', false)
        .whereILike(column, pattern)
        .limit(MATCH_LIMIT)

      const [byTitle, byBody] = await Promise.all([
        scoped('title').execute(),
        scoped('body').execute(),
      ])

      const ids = [...new Set([...byTitle, ...byBody].map((row) => Number(row.id)))]
      if (ids.length === 0)
        return empty()

      filters.push(builder => builder.whereIn('issues.id', ids))
    }

    const direction = query.descending ? 'desc' : 'asc'
    const column = `issues.${SORT_COLUMNS[query.sort]}`
    const after = query.descending ? '<' : '>'

    /**
     * A value from the cursor, as the column will take it.
     *
     * The cursor travels as text, so a comment count comes back as `'3'`. Bound
     * against an integer column that is a type error on Postgres rather than a
     * comparison, and the error is at the bottom of a page load somebody was
     * expecting rows from.
     */
    const bound = (value: string): string | number =>
      SORT_VALUE_TYPES[query.sort] === 'number' ? Number(value) : value

    /** One segment of the plan, as a query, limited to what is still needed. */
    const run = async (segment: KeysetSegment, remaining: number): Promise<any[]> => {
      let builder = scope()
      // Within a tie the sort column is fixed, so the id is the only thing left
      // to order by. Everywhere else the column leads and the id breaks ties,
      // which is what stops a page boundary landing inside one.
      let byId = false

      switch (segment.kind) {
        case 'all':
          break

        case 'afterId':
          builder = builder.where('issues.id', after, segment.afterId)
          byId = true
          break

        case 'tie':
          builder = segment.value === null
            ? builder.whereNull(column)
            : builder.where(column, '=', bound(segment.value))
          builder = builder.where('issues.id', after, segment.afterId)
          byId = true
          break

        case 'beyond':
          builder = builder.where(column, after, bound(segment.value))
          break

        case 'nulls':
          builder = builder.whereNull(column)
          byId = true
          break

        case 'nonNulls':
          builder = builder.whereNotNull(column)
          break
      }

      builder = builder
        .leftJoin('users', 'users.id', '=', 'issues.author_id')
        .select([
          'issues.id as id',
          'issues.number as number',
          'issues.title as title',
          'issues.state as state',
          'issues.state_reason as state_reason',
          'issues.comments_count as comments_count',
          'issues.created_at as created_at',
          'issues.updated_at as updated_at',
          'issues.external_author as external_author',
          'users.handle as handle',
        ])

      if (!byId)
        builder = builder.orderBy(column, direction)

      // `limit` last, and never before a `where`. This builder appends clauses
      // in call order rather than composing them, so a `where` added after a
      // `limit` lands after `LIMIT` in the SQL and Postgres rejects the whole
      // statement.
      return await builder
        .orderBy('issues.id', direction)
        .limit(remaining)
        .execute()
    }

    const found: any[] = []
    for (const segment of keysetPlan(query)) {
      if (found.length >= query.limit)
        break

      found.push(...await run(segment, query.limit - found.length))
    }

    const cursor = nextCursor(found, query)

    return response.json({
      issues: found.map((row) => ({
        number: Number(row.number),
        title: String(row.title),
        state: String(row.state),
        state_reason: row.state_reason ?? null,
        comments: Number(row.comments_count ?? 0),
        author: row.handle ?? row.external_author ?? null,
        created_at: row.created_at,
        updated_at: row.updated_at,
      })),
      next: cursor ? encodeCursor(cursor) : null,
    })
  },
})
