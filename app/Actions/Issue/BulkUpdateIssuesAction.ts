import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { list } from '../inputs'
import { authorizeRepository } from '../Repo/authorize'
import { recountOpenIssues } from '../Repo/counters'
import { deleteWhereIn, updateWhereIn } from '../Support/rows'
import { abilityFor, isBulkOperation, selectedNumbers } from './bulk'
import { refuse, succeed } from '../Support/forge'
import { recordMany } from './timeline'

/**
 * Close, reopen, label, unlabel or set a milestone on several issues at once.
 *
 * Triage is a bulk activity - somebody works down a list applying the same
 * label to eight things - and doing it one page load at a time is why it does
 * not get done.
 *
 * Each operation asks for the ability it would need on its own, so nothing is
 * reachable in bulk that is not reachable singly. That mapping lives in
 * `bulk.ts` rather than in a branch here, because a permission check written
 * per branch is a permission check that eventually gets missed on one.
 */
export default new Action({
  name: 'BulkUpdateIssues',
  description: 'Apply one change to several issues',
  method: 'POST',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    owner: { rule: schema.string() },
    repo: { rule: schema.string() },
    label: { rule: schema.string() },
    milestone_id: { rule: schema.number() },
    // One per ticked box, so an array whenever more than one is ticked. It
    // was declared a string, and the validator answered 422 to every bulk
    // change of two or more issues - the only kind there is a reason to do in
    // bulk.
    numbers: { rule: list },
    operation: { rule: schema.string() },
  },

  async handle(request: RequestInstance) {
    const operation = String(request.get('operation') ?? '')
    if (!isBulkOperation(operation))
      return refuse(request, 'That is not something this can do', 422)

    const auth = await authorizeRepository(request, abilityFor(operation))
    if (!auth.ok)
      return refuse(request, auth.error, auth.status)

    const { repository, user } = auth.context
    if (!user)
      return refuse(request, 'Unauthenticated', 401)

    const selection = selectedNumbers(request.get('numbers'))
    if (!selection.ok)
      return refuse(request, selection.error, 422)

    // Resolved to rows first, so an issue number from another repository - or a
    // pull request number, which shares the sequence - cannot be acted on by
    // being named here.
    const issues = await db
      .selectFrom('issues')
      .select(['id', 'number', 'state', 'locked', 'milestone_id'])
      .where('repository_id', '=', repository.id)
      .where('number', 'in', selection.numbers)
      .where('is_pull_request', '=', false)
      .execute()

    if (issues.length === 0)
      return refuse(request, 'None of those are issues on this repository', 404)

    const ids = issues.map(row => Number(row.id))

    /*
     * The same consequences as the single-issue actions, per issue.
     *
     * This used to write the rows and stop. Closing eight issues in bulk left
     * no "closed this" on any of their timelines and told none of their
     * subscribers, so a triage pass was invisible to everybody it affected -
     * and the one-at-a-time path, which records and notifies, looked like the
     * only one that worked. The writes stay batched; the history and the
     * notifications are per issue, as they would have been one at a time.
     */
    const context: BulkContext = {
      request,
      actor: { id: Number(user.id), handle: String(user.handle ?? '') },
      repository: { id: Number(repository.id), name: String(repository.name) },
      owner: String(request.get('owner') ?? '').trim().toLowerCase(),
    }

    if (operation === 'close' || operation === 'reopen')
      return setState(context, issues, operation === 'close')

    if (operation === 'milestone')
      return setMilestone(context, issues, request.get('milestone_id'))

    return setLabel(context, ids, request.get('label'), operation === 'label')
  },
})

interface BulkContext {
  request: RequestInstance
  actor: { id: number, handle: string }
  repository: { id: number, name: string }
  /** The owner's handle as the caller addressed it, for the notification's link. */
  owner: string
}

/**
 * Close or reopen, counting only the ones that actually moved.
 *
 * The repository's open-issue counter moves by the number that changed rather
 * than by the number selected: closing eight issues of which three were already
 * closed is a change of five, and a counter that drifts is worse than no
 * counter because it looks authoritative.
 *
 * A locked issue is left alone, as `UpdateIssueStateAction` refuses it one at
 * a time: nothing is reachable in bulk that is not reachable singly.
 */
async function setState(context: BulkContext, issues: any[], closing: boolean) {
  const { request } = context
  const moving = issues.filter(row => (String(row.state) === 'open') === closing && !row.locked)
  if (moving.length === 0)
    return succeed(request, { changed: [], unchanged: issues.length, operation: closing ? 'close' : 'reopen' }, 'Nothing to change')

  const movingIds = moving.map(row => Number(row.id))

  await updateWhereIn('issues', 'id', movingIds, closing
    ? { state: 'closed', state_reason: 'completed', closed_at: new Date().toISOString(), closed_by_id: context.actor.id }
    : { state: 'open', state_reason: null, closed_at: null, closed_by_id: null })

  await recountOpenIssues(context.repository.id)

  await recordMany(moving.map(row => ({
    subject: { type: 'issue' as const, id: Number(row.id) },
    kind: closing ? 'closed' as const : 'reopened' as const,
    actorId: context.actor.id,
  })))

  // A close is told to the thread, as it is one at a time; a reopen is not,
  // for the reason `UpdateIssueStateAction` gives.
  if (closing) {
    const { notify } = await import('../../Notifications/emit')

    for (const row of moving) {
      await notify('issue:closed', {
        actorId: context.actor.id,
        actorHandle: context.actor.handle,
        repositoryId: context.repository.id,
        owner: context.owner,
        repository: context.repository.name,
        subjectType: 'issue',
        subjectId: Number(row.id),
        number: Number(row.number),
        subscribeActor: false,
      })
    }
  }

  return succeed(request, {
    changed: moving.map(row => Number(row.number)),
    // Named so a caller can tell "nothing matched" from "everything was already
    // in that state", which look identical in the list of changes.
    unchanged: issues.length - movingIds.length,
    operation: closing ? 'close' : 'reopen',
  }, 'Issues updated')
}

async function setMilestone(context: BulkContext, issues: any[], requested: unknown) {
  const { request } = context
  const clearing = requested === undefined || requested === null || String(requested).trim() === ''
  let milestoneId: number | null = null

  if (!clearing) {
    const milestone = await db
      .selectFrom('milestones')
      .select(['id'])
      .where('id', '=', Number(requested))
      .where('repository_id', '=', context.repository.id)
      .executeTakeFirst()

    // A milestone from another repository would file these issues under
    // something that does not belong to them.
    if (!milestone)
      return refuse(request, 'No such milestone', 422)

    milestoneId = Number(milestone.id)
  }

  // Only the ones that move, so the timeline does not claim a change that
  // did not happen.
  const moving = issues.filter(row => (row.milestone_id === null || row.milestone_id === undefined ? null : Number(row.milestone_id)) !== milestoneId)

  if (moving.length > 0)
    await updateWhereIn('issues', 'id', moving.map(row => Number(row.id)), { milestone_id: milestoneId })

  // Titles for the timeline: the one joined, or on removal the one left,
  // which is what `MilestoneIssueAction` records.
  const involved = [...new Set([milestoneId, ...moving.map(row => row.milestone_id)].filter(id => id !== null && id !== undefined).map(Number))]
  const titles = new Map<number, string>()

  if (involved.length > 0) {
    const rows = await db.selectFrom('milestones').select(['id', 'title']).where('id', 'in', involved).execute()
    for (const row of rows)
      titles.set(Number(row.id), String(row.title))
  }

  await recordMany(moving.map(row => ({
    subject: { type: 'issue' as const, id: Number(row.id) },
    kind: milestoneId === null ? 'demilestoned' as const : 'milestoned' as const,
    actorId: context.actor.id,
    detail: { text: milestoneId === null ? (titles.get(Number(row.milestone_id)) ?? null) : (titles.get(milestoneId) ?? null) },
  })))

  return succeed(request, { changed: moving.length, milestone_id: milestoneId }, 'Milestone set')
}

/**
 * Add or remove one label across the selection.
 *
 * Resolved by name within the repository, matching how the new-issue form
 * sends labels: a name is what a form can honestly carry, and an id from
 * another repository's set would otherwise attach a foreign label.
 */
async function setLabel(context: BulkContext, ids: number[], requested: unknown, adding: boolean) {
  const { request } = context
  const name = String(requested ?? '').trim()
  if (!name)
    return refuse(request, 'No label was given', 422)

  const labels = await db
    .selectFrom('repository_labels')
    .select(['id', 'name'])
    .where('repository_id', '=', context.repository.id)
    .execute()

  const label = labels.find(row => String(row.name).toLowerCase() === name.toLowerCase())
  if (!label)
    return refuse(request, 'No such label', 422)

  const labelId = Number(label.id)

  const existing = await db
    .selectFrom('issue_labels')
    .select(['issue_id'])
    .where('label_id', '=', labelId)
    .where('issue_id', 'in', ids)
    .execute()

  const already = new Set(existing.map(row => Number(row.issue_id)))
  const entry = (id: number) => ({
    subject: { type: 'issue' as const, id },
    kind: adding ? 'labeled' as const : 'unlabeled' as const,
    actorId: context.actor.id,
    detail: { text: String(label.name) },
  })

  if (!adding) {
    const having = ids.filter(id => already.has(id))
    await deleteWhereIn('issue_labels', 'issue_id', having, { label_id: labelId })
    await recordMany(having.map(entry))

    return succeed(request, { changed: having.length, label: String(label.name), added: false }, 'Label removed')
  }

  // Already-labelled issues are skipped rather than inserted again, so the
  // count reported is what changed. The unique index on (issue, label) is what
  // holds when another save lands between this read and the insert.
  const missing = ids.filter(id => !already.has(id))

  if (missing.length > 0) {
    await db.insertOrIgnore('issue_labels', missing.map(id => ({ issue_id: id, repository_id: context.repository.id, label_id: labelId })))
    await recordMany(missing.map(entry))
  }

  return succeed(request, { changed: missing.length, label: String(label.name), added: true }, 'Label added')
}
