/**
 * The denormalized counters, recomputed from the rows they count.
 *
 * `repositories.open_issues_count` and `issues.comments_count` exist so a list
 * does not have to run a `COUNT` per row. Every writer is supposed to keep them
 * in step with the thing they count, and every writer in this application did
 * it the same way:
 *
 *     .set(eb => ({ open_issues_count: eb('open_issues_count', '+', 1) }))
 *
 * which emits `UPDATE "repositories" SET  WHERE "id" = $1`. An empty `SET`.
 * The query builder drops the expression-callback form silently - the same
 * defect its `where` had, and the reason `ListIssuesAction` is written entirely
 * out of single-column predicates. Postgres rejects the statement, the error is
 * swallowed by the `try` around it or surfaces as a failed request nobody
 * connected to a counter, and **not one counter in this product has ever
 * moved**. Every repository has said `0 open issues` since the day it was
 * created, and every issue has said `0 comments`.
 *
 * So they are recomputed rather than adjusted. It costs one indexed `COUNT`
 * per mutation instead of an arithmetic update, and it buys three things worth
 * more than that:
 *
 * - It is **correct under concurrency**. Two people closing two issues at once
 *   cannot both read 5 and write 4.
 * - It is **self-healing**. The first close on a repository whose counter has
 *   been wrong since it was created fixes the counter.
 * - It **cannot drift**, so nothing has to be right in every one of seven call
 *   sites forever.
 *
 * A counter is only worth denormalizing when the query it saves is expensive,
 * and this one is a count over an index. If that ever stops being true the
 * answer is a materialized count, not an increment nobody can verify.
 */

import { portable } from '../Support/sql'

/**
 * Recompute a repository's open issue count.
 *
 * Issues only, not pull requests: they share the table and the numbering, and
 * `open_issues_count` on a repository has always meant issues.
 */
export async function recountOpenIssues(repositoryId: number): Promise<number | null> {
  return await recount(
    `SELECT COUNT(*) FROM "issues" WHERE "repository_id" = $1 AND "is_pull_request" = false AND "state" = 'open'`,
    'repositories',
    'open_issues_count',
    repositoryId,
  )
}

/** Recompute a repository's star count, for the same reasons as above. */
export async function recountStars(repositoryId: number): Promise<number | null> {
  return await recount(`SELECT COUNT(*) FROM "stars" WHERE "repository_id" = $1`, 'repositories', 'stars_count', repositoryId)
}

/**
 * Recompute how many forks point back at a repository.
 *
 * The one count whose source is the table being updated, and MySQL refuses
 * `UPDATE t ... (SELECT ... FROM t)` outright (error 1093). Wrapping the count
 * in a derived table makes MySQL materialize it first, and the aggregate is
 * what stops the optimizer merging the derived table back into the outer
 * statement - so the same text runs on MySQL and Postgres.
 */
export async function recountForks(repositoryId: number): Promise<number | null> {
  return await recount(
    `SELECT "c"."n" FROM (SELECT COUNT(*) AS "n" FROM "repositories" WHERE "parent_id" = $1) AS "c"`,
    'repositories',
    'forks_count',
    repositoryId,
  )
}

/** Recompute one issue's comment count. */
export async function recountComments(issueId: number): Promise<number | null> {
  return await recount(
    `SELECT COUNT(*) FROM "issue_comments" WHERE "commentable_type" = 'issue' AND "commentable_id" = $1`,
    'issues',
    'comments_count',
    issueId,
  )
}

/**
 * One count, written back in the same statement that computes it.
 *
 * These used to be two statements, a `COUNT` and then an `UPDATE` with the
 * number it returned. Two writers racing could each count before the other's
 * row landed and the later write would store the stale count, which is the very
 * drift recomputing was meant to rule out. `SET x = (SELECT COUNT(*) ...)`
 * counts and writes under the one statement's lock, so the last writer always
 * stores a count that includes its own change.
 *
 * The number is read back afterwards only to report it. That read can be stale
 * by the time it returns, and it does not matter: nothing writes it anywhere.
 */
async function recount(
  count: string,
  table: 'repositories' | 'issues',
  target: 'open_issues_count' | 'stars_count' | 'forks_count' | 'comments_count',
  id: number,
): Promise<number | null> {
  if (!Number.isFinite(id) || id <= 0)
    return null

  try {
    // The subquery takes $1 and the outer `WHERE` takes $2, both the same id,
    // because `portable()` turns `$n` into positional `?` for MySQL and a
    // repeated `$1` would leave the second `?` without a value.
    await db.unsafe(
      portable(`UPDATE "${table}" SET "${target}" = (${count}) WHERE "id" = $2`),
      [id, id],
    ).execute()

    const row = await db
      .selectFrom(table as any)
      .select([target] as any)
      .where('id', '=', id)
      .executeTakeFirst()

    return Number((row as any)?.[target] ?? 0)
  }
  catch {
    // A wrong count is a wrong number on a list. It is never worth failing the
    // close, the comment or the merge that prompted it.
    return null
  }
}

/**
 * Move a repository's number counter up to at least `highest`, never down.
 *
 * One conditional `UPDATE` rather than a read and a write, so it composes with
 * `allocateNumber`'s compare-and-swap: whichever lands second sees the other's
 * value, and a local issue opened during an import or a mirror sync can neither
 * take a number upstream already used nor be rolled back beneath one.
 */
export async function advanceIssueCounter(repositoryId: number, highest: number): Promise<void> {
  if (!Number.isFinite(repositoryId) || repositoryId <= 0 || !Number.isFinite(highest) || highest <= 0)
    return

  await db
    .updateTable('repositories')
    .set({ issue_counter: highest })
    .where('id', '=', repositoryId)
    .where('issue_counter', '<', highest)
    .execute()
}
