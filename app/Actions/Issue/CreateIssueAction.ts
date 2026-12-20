import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { appendAttachments } from '../Attachment/upload'
import { list } from '../inputs'
import { BODY_TOO_LONG, bodyTooLong } from '../Markdown/limits'
import { allocateNumber, authorizeRepository } from '../Repo/authorize'
import { recountOpenIssues } from '../Repo/counters'
import { recordCrossReferences } from './crossReferences'
import { refuse } from '../Support/forge'
import { singleLine } from '../Support/singleLine'
import { mentionedUserIds } from '../../Notifications/mentions'

/**
 * Open an issue.
 *
 * The number is allocated from the repository's shared counter before the
 * insert, so an issue and a pull request never collide on `#12`.
 */
export default new Action({
  name: 'CreateIssue',
  description: 'Open an issue on a repository',
  method: 'POST',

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
    title: { rule: schema.string().required() },
    body: { rule: schema.string() },
    // Label names, however many arrived. The new-issue form posts a checkbox
    // per label, so one tick reaches the server as a bare string and a
    // declared array refused the whole issue - which `applyLabels` was already
    // written to accept.
    labels: { rule: list },
    milestone_id: { rule: schema.number() },
    // The template the form was opened from. Its declared labels apply even
    // for a reporter who may not label: they are the maintainers' choice, made
    // in the repository, not the reporter's.
    template: { rule: schema.string() },
  },

  responses: {
    201: { description: 'The issue, with the number it was given.' },
    401: { description: 'Unauthenticated.' },
    422: { description: 'A title is required, and a body holds at most 65,536 characters. An issue with no title is a row nobody can find again.' },
    404: { description: 'No such repository or issue, or none this caller may see. A private repository answers this rather than 403, because a 403 confirms it exists.' },
  },

  async handle(request: RequestInstance) {
    // Anyone who can read a repository may open an issue on it; that is what
    // makes an issue tracker useful to people who are not contributors.
    const auth = await authorizeRepository(request, 'issue:open')
    if (!auth.ok)
      return refuse(request, auth.error, auth.status)

    const { repository, user } = auth.context
    if (!user)
      return refuse(request, 'Unauthenticated', 401)

    // One line. A newline in a title is a header injected into every email
    // about this issue, and a subject that breaks in two in every client.
    const title = singleLine(request.get('title'))
    if (!title)
      return refuse(request, 'An issue needs a title', 422)

    if (title.length > 255)
      return refuse(request, 'That title is too long', 422)

    // Measured on what was typed, before any attachment links are appended:
    // those are ours, and refusing a report because its screenshots made it
    // long would be refusing it for something the author did not write.
    if (bodyTooLong(String(request.get('body') ?? '')))
      return refuse(request, BODY_TOO_LONG, 422)

    /*
     * Labels and a milestone are triage, and opening an issue is not.
     *
     * Anybody who can read a repository may open an issue on it, and this used
     * to apply whatever labels and milestone they sent - so a stranger could
     * file straight into `security`, `release-blocker` or the next milestone,
     * which `LabelIssueAction` and `MilestoneIssueAction` refuse them. From a
     * caller without those abilities both are dropped rather than refused:
     * the form offers them to everybody, and losing a report over them is the
     * wrong trade. A template's own labels still apply, below.
     */
    const mayLabel = auth.context.can('issue:label')
    const mayMilestone = auth.context.can('issue:milestone')

    const milestoneId = mayMilestone && request.get('milestone_id') ? Number(request.get('milestone_id')) : null
    if (milestoneId !== null) {
      const milestone = await db
        .selectFrom('milestones')
        .select(['id'])
        .where('id', '=', milestoneId)
        .where('repository_id', '=', repository.id)
        .executeTakeFirst()

      // A milestone from another repository would show this issue in a list it
      // does not belong to.
      if (!milestone)
        return refuse(request, 'No such milestone', 422)
    }

    const number = await allocateNumber(repository.id)

    // The screenshot is usually the report. Stored here and appended to the
    // body, because the form has no editor to insert a link into: picking a
    // file and submitting is the whole interaction.
    const files = request.getFiles?.('attachments') ?? []
    const uploaded = files.length > 0
      ? await appendAttachments(String(request.get('body') ?? ''), files, Number(repository.id), user.id)
      : { body: String(request.get('body') ?? ''), attached: [] as string[], refused: [] as string[] }

    const created = await db
      .insertInto('issues')
      .values({
        repository_id: repository.id,
        number,
        title,
        body: uploaded.body,
        author_id: user.id,
        state: 'open',
        milestone_id: milestoneId,
        locked: false,
        comments_count: 0,
        is_pull_request: false,
      })
      .returning(['id'])
      .executeTakeFirst()

    await recountOpenIssues(Number(repository.id))

    // Labels chosen while writing, by somebody who may label, or the ones the
    // chosen template declares, for somebody who may not. Only labels that
    // already exist on this repository. Names that do not match are ignored
    // rather than rejected, because losing a whole report over a stale label in
    // a bookmarked form is the wrong trade.
    const applied = await applyLabels(
      Number(created?.id),
      repository.id,
      mayLabel ? request.get('labels') : await templateLabels(repository, request.get('template')),
    )

    // A new report often opens by naming the issue it follows on from, and that
    // link is worth more on the older issue than on this one.
    const references = await recordCrossReferences(
      { subject: { type: 'issue', id: Number(created?.id) }, number, repositoryId: repository.id },
      user.id,
      uploaded.body,
    )

    const { notify } = await import('../../Notifications/emit')
    await notify('issue:opened', {
      actorId: user.id,
      actorHandle: user.handle,
      repositoryId: repository.id,
      owner: String(request.get('owner') ?? '').trim().toLowerCase(),
      repository: repository.name,
      subjectType: 'issue',
      subjectId: Number(created?.id),
      number,
      title,
      // The body is where a new report names who should look at it.
      mentioned: await mentionedUserIds(uploaded.body),
      subscribeActor: 'author',
    })

    return response.json({
      id: Number(created?.id),
      number,
      title,
      state: 'open',
      labels: applied,
      references,
      attachments: uploaded.attached,
      refused: uploaded.refused,
      url: `/${request.get('owner')}/${repository.name}/issue/${number}`,
    }, 201)
  },
})

/**
 * The labels a template on the default branch declares, for a reporter who may
 * not choose labels themselves.
 *
 * Read from the repository rather than taken from the form: the form's ticked
 * boxes are whatever the request says, and the template is what a maintainer
 * committed. Nothing when the slug names no template.
 */
async function templateLabels(repository: any, slug: unknown): Promise<string[]> {
  const wanted = String(slug ?? '').trim()
  if (!wanted)
    return []

  try {
    const { ownerHandleFor } = await import('../Repo/owner')
    const { servablePathFor } = await import('../Git/access')
    const { listTree, readBlob } = await import('../Browse/load')
    const { loadTemplates } = await import('./templates')

    const owner = await ownerHandleFor(repository)
    const diskPath = owner ? await servablePathFor(owner, String(repository.name)) : null
    if (!diskPath)
      return []

    const templates = await loadTemplates(diskPath, String(repository.default_branch ?? 'main'), { listTree, readBlob })

    return templates.find(template => template.slug === wanted)?.labels ?? []
  }
  catch {
    return []
  }
}

/**
 * Attach the requested labels, resolved by name within this repository.
 *
 * By name rather than by id because that is what a form can honestly send: an
 * id from another repository's label set would otherwise attach it here, and
 * checking the ids costs the same query as resolving the names.
 */
async function applyLabels(issueId: number, repositoryId: number, requested: unknown): Promise<string[]> {
  if (!issueId)
    return []

  const names = (Array.isArray(requested) ? requested : [requested])
    .filter(value => value !== undefined && value !== null && String(value).trim() !== '')
    .map(value => String(value).trim().toLowerCase())

  if (names.length === 0)
    return []

  const labels = await db
    .selectFrom('repository_labels')
    .select(['id', 'name'])
    .where('repository_id', '=', repositoryId)
    .execute()

  const matched = labels.filter(row => names.includes(String(row.name).toLowerCase()))
  if (matched.length === 0)
    return []

  await db
    .insertInto('issue_labels')
    .values(matched.map(row => ({ issue_id: issueId, repository_id: repositoryId, label_id: Number(row.id) })))
    .execute()

  return matched.map(row => String(row.name))
}
