import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { recordCrossReferences } from '../Issue/crossReferences'
import { syncIssueRow } from './issueRow'
import { isSafeRef, runGit } from '../Git/git'
import { repositoryPath } from '../Git/storage'
import { authorizeRepository } from '../Repo/authorize'
import { editPullRequest, mayEdit } from './state'
import { refuse } from '../Support/forge'

/**
 * Edit a pull request's title, body, or base branch.
 *
 * Retargeting the base is the part that does real work. The base branch decides
 * the merge base, which decides the diff, which decides what every review thread
 * is anchored against, so moving it recomputes `base_sha` and re-derives whether
 * this pull request is stacked on another one. Recording a new base without the
 * new merge base would leave the review showing a diff that no longer matches
 * what would be merged.
 */
export default new Action({
  name: 'UpdatePullRequest',
  description: 'Edit a pull request title, body, or base branch',
  method: 'PUT',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    owner: { rule: schema.string() },
    repo: { rule: schema.string() },
    number: { rule: schema.number() },
  },

  async handle(request: RequestInstance) {
    const auth = await authorizeRepository(request, 'repository:read')
    if (!auth.ok)
      return refuse(request, auth.error, auth.status)

    const { repository, user, can } = auth.context
    if (!user)
      return refuse(request, 'Unauthenticated', 401)

    const number = Number(request.get('number'))
    const pullRequest = await db
      .selectFrom('pull_requests')
      .select(['id', 'state', 'author_id', 'head_branch', 'head_sha', 'base_branch'])
      .where('repository_id', '=', repository.id)
      .where('number', '=', number)
      .executeTakeFirst()

    if (!pullRequest)
      return refuse(request, 'No such pull request', 404)

    const isAuthor = Number(pullRequest.author_id) === user.id
    if (!mayEdit({ isAuthor, canEditAny: can('pull:edit-any') }))
      return refuse(request, 'Forbidden', 403)

    const result = editPullRequest(
      {
        state: pullRequest.state as 'open' | 'closed' | 'merged',
        headBranch: String(pullRequest.head_branch),
      },
      {
        title: field(request, 'title'),
        body: field(request, 'body'),
        base: field(request, 'base'),
      },
    )

    if (!result.ok)
      return refuse(request, result.error, result.status)

    const changes: Record<string, unknown> = { ...result.changes }
    let retargeted = false
    const base = result.changes.base_branch

    if (base !== undefined && base !== String(pullRequest.base_branch)) {
      if (!isSafeRef(base))
        return refuse(request, 'That branch name cannot be used', 422)

      const resolved = repositoryPath(String(request.get('owner')), repository.name)
      if (!resolved.ok)
        return refuse(request, 'Repository not found', 404)

      const baseSha = await revision(resolved.path!, base)
      if (!baseSha)
        return refuse(request, `There is no branch named ${base}`, 422)

      changes.base_sha = baseSha

      /*
       * A new base is a new diff, and what was reviewed is not it.
       *
       * Retargeting from `develop` to `main` brings every commit on develop
       * that main lacks into the change. Approvals of the one-file diff kept
       * counting - with or without `dismiss_stale_reviews`, which only looks
       * at the head - an armed auto-merge then fired into main, and the cached
       * mergeability described the old base. All three start over.
       */
      changes.mergeable_state = 'unknown'
      changes.auto_merge_strategy = null
      changes.auto_merge_by_id = null
      retargeted = true

      // The stack is derived from branch topology rather than declared, so
      // retargeting can join a stack, leave one, or move within it. Recomputing
      // here keeps that the single source of the relationship.
      const parent = await db
        .selectFrom('pull_requests')
        .select(['id'])
        .where('repository_id', '=', repository.id)
        .where('head_branch', '=', base)
        .where('state', '=', 'open')
        .executeTakeFirst()

      const parentId = parent ? Number(parent.id) : null

      // A pull request cannot be stacked on itself, which is reachable by
      // retargeting onto a branch that is its own head elsewhere in the table.
      changes.stack_parent_id = parentId === Number(pullRequest.id) ? null : parentId

      /*
       * Nor on anything stacked on top of it.
       *
       * Refusing only the self-parent left the two-step version open: B sits on
       * A, then A is retargeted onto B's head. Each became the other's parent,
       * each was blocked by "must be merged first" forever, and nothing in the
       * interface could untangle it. Walk up from the proposed parent; reaching
       * this pull request means the retarget would close a loop.
       */
      let ancestor = changes.stack_parent_id as number | null
      const seen = new Set<number>()
      while (ancestor !== null && !seen.has(ancestor) && seen.size < 64) {
        if (ancestor === Number(pullRequest.id))
          return refuse(request, 'That base is stacked on this pull request, so retargeting onto it would make a loop', 422)

        seen.add(ancestor)
        const up = await db
          .selectFrom('pull_requests')
          .select(['stack_parent_id'])
          .where('id', '=', ancestor)
          .executeTakeFirst()
        ancestor = up?.stack_parent_id ? Number(up.stack_parent_id) : null
      }
    }

    if (Object.keys(changes).length > 0) {
      await db
        .updateTable('pull_requests')
        .set(changes)
        .where('id', '=', Number(pullRequest.id))
        .execute()

      if (retargeted) {
        const approved: any[] = await db
          .selectFrom('pull_request_reviews')
          .select(['reviewer_id'])
          .where('pull_request_id', '=', Number(pullRequest.id))
          .where('state', '=', 'approved')
          .execute()

        await db
          .updateTable('pull_request_reviews')
          .set({ state: 'dismissed', dismissed_reason: `The base changed to ${String(changes.base_branch)}` })
          .where('pull_request_id', '=', Number(pullRequest.id))
          .where('state', '=', 'approved')
          .execute()

        // Asked again, as a dismissal by hand does: the approval answered a
        // request about a diff that no longer exists.
        const reviewers = [...new Set(approved.map(row => Number(row.reviewer_id)))]
        if (reviewers.length > 0) {
          await db
            .updateTable('pull_request_reviewers')
            .set({ responded_at: null })
            .where('pull_request_id', '=', Number(pullRequest.id))
            .where('reviewer_type', '=', 'user')
            .where('reviewer_id', 'in', reviewers)
            .execute()
        }
      }

      // The shadow row carries title and body, so an edit that changes either
      // has to reach it. `syncIssueRow` writes only the keys it is given, so
      // retargeting a base leaves the title alone rather than blanking it.
      if (changes.title !== undefined || changes.body !== undefined) {
        await syncIssueRow({
          repositoryId: Number(repository.id),
          number,
          ...(changes.title === undefined ? {} : { title: String(changes.title) }),
          ...(changes.body === undefined ? {} : { body: changes.body === null ? null : String(changes.body) }),
          state: String(pullRequest.state ?? 'open'),
        })
      }
    }

    /*
     * A reference edited into the body counts, exactly as it does on an issue.
     *
     * Only when `body` was supplied: omitting it leaves the body alone, so
     * scanning the old text again would be work with no possible result.
     * Already-recorded references are not written twice, so editing a body for
     * any other reason records nothing. See `UpdateIssueAction`, which this
     * mirrors.
     */
    const editedBody = field(request, 'body')

    if (editedBody !== undefined) {
      await recordCrossReferences(
        { subject: { type: 'pull_request', id: Number(pullRequest.id) }, number, repositoryId: repository.id },
        user.id,
        String(editedBody),
      )
    }

    return response.json({
      number,
      title: changes.title ?? undefined,
      base: changes.base_branch ?? String(pullRequest.base_branch),
      stacked_on: changes.stack_parent_id ?? undefined,
      updated: Object.keys(changes),
    })
  },
})

/**
 * A field the caller supplied, or undefined when they did not.
 *
 * Absent and empty mean different things here: omitting `body` leaves it alone,
 * sending an empty one clears it. Coercing everything with `String()` up front
 * would erase that distinction.
 */
function field(request: any, name: string): string | undefined {
  const value = request.get(name)

  return value === undefined || value === null ? undefined : String(value)
}

/** The commit a branch points at, or null when the branch does not exist. */
async function revision(path: string, ref: string): Promise<string | null> {
  const result = await runGit(path, ['rev-parse', '--verify', `refs/heads/${ref}`])

  return result.ok ? result.stdout.trim() : null
}
