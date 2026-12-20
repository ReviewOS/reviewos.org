import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { authorizeRepository } from '../Repo/authorize'
import { recountOpenIssues } from '../Repo/counters'
import { record } from './timeline'
import { transitionIssue } from './state'

/**
 * Close or reopen an issue.
 *
 * The author may close their own issue without triage rights: withdrawing a
 * report you filed is not a privileged act. They may reopen it only if they
 * were the one who closed it - see below.
 */
export default new Action({
  name: 'UpdateIssueState',
  description: 'Close or reopen an issue',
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
    reason: { rule: schema.string() },
    state: { rule: schema.string() },
  },

  async handle(request: RequestInstance) {
    const auth = await authorizeRepository(request, 'repository:read')
    if (!auth.ok)
      return response.json({ error: auth.error }, auth.status)

    const { repository, user, can } = auth.context
    if (!user)
      return response.json({ error: 'Unauthenticated' }, 401)

    const transition = String(request.get('state') ?? '')
    if (transition !== 'close' && transition !== 'reopen')
      return response.json({ error: 'State must be close or reopen' }, 422)

    const number = Number(request.get('number'))
    const issue = await db
      .selectFrom('issues')
      .select(['id', 'state', 'locked', 'author_id', 'is_pull_request', 'closed_by_id'])
      .where('repository_id', '=', repository.id)
      .where('number', '=', number)
      .executeTakeFirst()

    if (!issue)
      return response.json({ error: 'No such issue' }, 404)

    /*
     * The author path is a write, and is authorized as one.
     *
     * Only non-authors were asked for more than `repository:read`, so a token
     * carrying `contents: read` closed and reopened its owner's issues and an
     * archived repository took the change. An author may close what they
     * opened because they may open it, so that is what is asked - of the person
     * and the token both, which `can` applies.
     */
    if (repository.is_archived)
      return response.json({ error: 'This repository is archived. Unarchive it to make changes.' }, 409)

    const isAuthor = Number(issue.author_id) === user.id
    const authorAbility = issue.is_pull_request ? 'pull:open' : 'issue:open'
    if (!can('issue:close') && !(isAuthor && can(authorAbility)))
      return response.json({ error: 'Forbidden' }, 403)

    /*
     * Undoing your own close is yours; undoing a maintainer's is not.
     *
     * The author rule was symmetric, so a reporter whose issue a maintainer
     * closed as a duplicate or as not planned could reopen it, and again after
     * every close - a triage decision anybody who filed the issue could
     * overrule. Withdrawing a report and changing your mind are both the
     * author's; a close somebody else made, or one with no person behind it
     * (a commit that said `fixes`), takes the ability to reverse.
     */
    if (!can('issue:close') && transition === 'reopen' && String(issue.state) === 'closed'
      && Number(issue.closed_by_id ?? 0) !== Number(user.id)) {
      return response.json({ error: 'Only a maintainer can reopen an issue somebody else closed' }, 403)
    }

    const result = transitionIssue(
      { state: issue.state as 'open' | 'closed', locked: Boolean(issue.locked) },
      transition,
      request.get('reason') ? String(request.get('reason')) : null,
    )

    if (!result.ok)
      return response.json({ error: result.error }, result.status)

    // The previous state used to matter, because the counter was adjusted by
    // one and a repeated close would have moved it twice. It is recomputed now,
    // so only the new state does.
    const nowOpen = result.state === 'open'

    await db
      .updateTable('issues')
      .set({
        state: result.state,
        state_reason: result.reason,
        closed_at: nowOpen ? null : new Date().toISOString(),
        closed_by_id: nowOpen ? null : user.id,
      })
      .where('id', '=', Number(issue.id))
      .execute()

    // The counter only tracks issues, so a pull request must not move it. It is
    // recomputed rather than adjusted, which also means a repeated close cannot
    // move it twice - see `app/Actions/Repo/counters`.
    if (!issue.is_pull_request)
      await recountOpenIssues(Number(repository.id))

    await record(
      { type: 'issue', id: Number(issue.id) },
      result.state === 'closed' ? 'closed' : 'reopened',
      user ? Number(user.id) : null,
    )

    // Only a close is worth telling people about. A reopen is usually the same
    // person correcting themselves a moment later, and a notification for it
    // teaches the thread's watchers that the product is noisy.
    if (result.state === 'closed') {
      const { notify } = await import('../../Notifications/emit')
      await notify('issue:closed', {
        actorId: user.id,
        actorHandle: user.handle,
        repositoryId: repository.id,
        owner: String(request.get('owner') ?? '').trim().toLowerCase(),
        repository: repository.name,
        subjectType: 'issue',
        subjectId: Number(issue.id),
        number,
        // Closing somebody else's issue does not sign you up for the rest of it.
        subscribeActor: false,
      })
    }

    return response.json({ number, state: result.state, state_reason: result.reason })
  },
})
