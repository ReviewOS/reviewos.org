import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { canOnRepository } from '../../Permissions'
import { permissionOn } from '../Git/access'
import { authorizeRepository } from '../Repo/authorize'
import { recordMany } from './timeline'

/**
 * Set who is working on an issue.
 *
 * The whole set is replaced rather than added to, the same way labels are: a
 * client that shows a picker and sends what the user chose should not have to
 * work out which assignees were removed.
 *
 * An assignee has to be able to see the repository. Assigning a stranger to a
 * private issue would put it in their list and tell them it exists.
 *
 * Whoever is newly assigned is notified (`issue:assigned`) and subscribed to
 * the thread with the reason `assigned`.
 */
export default new Action({
  name: 'AssignIssue',
  description: 'Replace the assignees on an issue',
  method: 'PUT',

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
    number: { rule: schema.number().required() },
    // An array of handles, which is what the handler reads and what every
    // client sends. A string rule here refused the ordinary request.
    assignees: { rule: schema.array() },
  },

  responses: {
    200: { description: 'The assignees as they now stand.' },
    401: { description: 'Unauthenticated.' },
    403: { description: 'Assigning somebody needs write access to the repository.' },
    404: { description: 'No such repository or issue, or none this caller may see. A private repository answers this rather than 403, because a 403 confirms it exists.' },
  },

  async handle(request: RequestInstance) {
    const auth = await authorizeRepository(request, 'issue:assign')
    if (!auth.ok)
      return response.json({ error: auth.error }, auth.status)

    const { repository, user } = auth.context

    const number = Number(request.get('number'))
    const issue = await db
      .selectFrom('issues')
      .select(['id', 'title', 'is_pull_request'])
      .where('repository_id', '=', repository.id)
      .where('number', '=', number)
      .executeTakeFirst()

    if (!issue)
      return response.json({ error: 'No such issue' }, 404)

    const requested = request.get('assignees')
    const handles: string[] = Array.isArray(requested)
      ? [...new Set(requested.map((handle: unknown) => String(handle).trim().toLowerCase()).filter(Boolean))]
      : []

    if (handles.length > 10)
      return response.json({ error: 'An issue takes at most ten assignees' }, 422)

    const users = handles.length === 0
      ? []
      : await db.selectFrom('users').select(['id', 'handle']).where('handle', 'in', handles).execute()

    const unknown = handles.filter(handle => !users.some((row) => String(row.handle).toLowerCase() === handle))
    if (unknown.length > 0)
      return response.json({ error: `No such user: ${unknown.join(', ')}` }, 422)

    // Checked through the same rule the request itself went through, rather
    // than a second reading of visibility here. Two answers to "can this person
    // see this repository" is how they come to disagree.
    for (const row of users) {
      const grants = await permissionOn(repository, Number(row.id))
      const visible = canOnRepository({
        userId: Number(row.id),
        visibility: repository.visibility,
        ownerUserId: repository.owner_type === 'user' ? repository.owner_id : null,
        ...grants,
      }, 'repository:read')

      if (!visible)
        return response.json({ error: `${row.handle} cannot see this repository` }, 422)
    }

    const issueId = Number(issue.id)

    /*
     * Read, delete and insert as one unit, with the issue row locked first.
     *
     * Two saves at once used to interleave - both deleted, then both inserted -
     * and the issue kept the union of the two sets with the overlap assigned
     * twice. The lock makes the second save wait and then read what the first
     * wrote, so the timeline below records the real difference too. A no-op
     * update takes the row lock on both engines.
     */
    const before: any[] = await db.transaction(async (handle: unknown) => {
      const tx: any = handle
      await tx.updateTable('issues').set({ id: issueId }).where('id', '=', issueId).execute()

      // Read before the delete, so the timeline records the difference rather
      // than restating the whole set every time somebody saves.
      const previous = await tx
        .selectFrom('issue_assignees')
        .innerJoin('users', 'users.id', '=', 'issue_assignees.user_id')
        .select(['users.handle as handle', 'users.id as id'])
        .where('issue_assignees.issue_id', '=', issueId)
        .execute()

      await tx.deleteFrom('issue_assignees').where('issue_id', '=', issueId).execute()

      if (users.length > 0) {
        await tx
          .insertInto('issue_assignees')
          .values(users.map(row => ({ issue_id: issueId, repository_id: Number(repository.id), user_id: Number(row.id) })))
          .execute()
      }

      return previous
    })

    const had = new Set<string>(before.map(row => String(row.handle)))
    const now = new Set<string>(users.map((row) => String(row.handle)))
    const subject = { type: 'issue' as const, id: Number(issue.id) }
    const actorId = user ? Number(user.id) : null

    await recordMany([
      ...[...now].filter(handle => !had.has(handle)).map(handle => ({ subject, kind: 'assigned' as const, actorId, detail: { text: handle } })),
      ...[...had].filter(handle => !now.has(handle)).map(handle => ({ subject, kind: 'unassigned' as const, actorId, detail: { text: handle } })),
    ])

    /*
     * The people just assigned are told, and subscribed as `assigned`.
     *
     * Neither happened before: assigning somebody put the issue in their list
     * and said nothing, and nothing they had not otherwise subscribed to
     * reached them afterwards - so "you were assigned" was a reason the inbox
     * knew how to word and never had occasion to. Only the additions: saving
     * the picker again does not re-announce the people already on it.
     */
    const added = users
      .filter(row => !had.has(String(row.handle)))
      .map(row => Number(row.id))

    if (user && added.length > 0) {
      const { notify } = await import('../../Notifications/emit')
      await notify('issue:assigned', {
        actorId: Number(user.id),
        actorHandle: String(user.handle ?? ''),
        repositoryId: Number(repository.id),
        owner: String(request.get('owner') ?? '').trim().toLowerCase(),
        repository: String(repository.name),
        subjectType: issue.is_pull_request ? 'pull_request' : 'issue',
        subjectId: Number(issue.id),
        number,
        title: String(issue.title ?? ''),
        assigned: added,
        // Assigning yourself is not news to you, but it is still a reason to
        // hear what happens next.
        subscribeActor: added.includes(Number(user.id)) ? 'assigned' : false,
      })
    }

    return response.json({ number, assignees: users.map((row) => row.handle) })
  },
})
