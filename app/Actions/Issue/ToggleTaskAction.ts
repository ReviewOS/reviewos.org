import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { toggleTask } from '../Markdown/tasks'
import { authorizeRepository } from '../Repo/authorize'
import { coerced } from '../inputs'

/**
 * Tick or untick one task list item, on an issue body or on a comment.
 *
 * The edit lands in the markdown source, character for character: the rendered
 * checkbox is a view of the document, not the document. Everything else in the
 * body is left exactly as written, because a body is somebody's writing and
 * ticking a box is not permission to reformat it.
 *
 * **Ticking a box is editing the text, and needs the same permission.** The
 * author may tick their own; anybody else needs `issue:edit-any`, exactly as
 * `UpdateIssueAction` and `UpdateCommentAction` ask. This used to require only
 * `issue:comment`, which is read access: anybody who could see a public
 * repository could tick or untick the release checklist a maintainer wrote,
 * and the change landed in the maintainer's own words with no edit marker.
 * The edit is still confined to the one character inside the brackets, which
 * is why it is not marked as an edit - but who may make it is the same
 * question as who may make any other.
 */
export default new Action({
  name: 'ToggleTask',
  description: 'Tick or untick a task list item',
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
    checked: { rule: schema.string() },
    comment_id: { rule: coerced },
    expected: { rule: schema.string() },
    index: { rule: coerced },
  },

  async handle(request: RequestInstance) {
    // Read access to find the issue at all; whether this person may edit the
    // text they are ticking is decided below, once the author is known.
    const auth = await authorizeRepository(request, 'issue:comment')
    if (!auth.ok)
      return response.json({ error: auth.error }, auth.status)

    const { repository, user, can } = auth.context
    if (!user)
      return response.json({ error: 'Unauthenticated' }, 401)

    // Frozen, by definition, the same as every other edit to an issue's text.
    if (repository.is_archived)
      return response.json({ error: 'This repository is archived. Unarchive it to make changes.' }, 409)

    const number = Number(request.get('number'))
    const commentId = request.get('comment_id') ? Number(request.get('comment_id')) : null
    const index = Number(request.get('index'))
    const checked = String(request.get('checked') ?? '') === 'true'
    const expectedRaw = request.get('expected')
    const expected = expectedRaw === undefined || expectedRaw === null
      ? undefined
      : String(expectedRaw) === 'true'

    const issue = await db
      .selectFrom('issues')
      .select(['id', 'body', 'locked', 'author_id', 'is_pull_request'])
      .where('repository_id', '=', repository.id)
      .where('number', '=', number)
      .executeTakeFirst()

    if (!issue)
      return response.json({ error: 'No such issue' }, 404)

    // A locked conversation is locked for this too. Ticking somebody's checklist
    // on a thread that has been closed to comment is the same act.
    if (issue.locked)
      return response.json({ error: 'This conversation is locked' }, 403)

    if (commentId !== null)
      return toggleOnComment(commentId, Number(issue.id), index, checked, expected, (authorId) => {
        return can('issue:edit-any') || (authorId === Number(user.id) && can('issue:comment'))
      })

    const isAuthor = Number(issue.author_id) === Number(user.id)
    const authorAbility = issue.is_pull_request ? 'pull:open' : 'issue:open'
    if (!can('issue:edit-any') && !(isAuthor && can(authorAbility)))
      return response.json({ error: 'Only the author or a maintainer can tick these tasks' }, 403)

    const result = toggleTask(String(issue.body ?? ''), index, checked, expected)
    if (!result.ok)
      return response.json({ error: result.error }, 409)

    if (result.changed) {
      await db
        .updateTable('issues')
        .set({ body: result.source })
        .where('id', '=', Number(issue.id))
        .execute()
    }

    return response.json({ number, index, checked, changed: result.changed })
  },
})

/**
 * The same, on a comment.
 *
 * Scoped to the issue it was reached through, so a comment id from another
 * issue - or another repository - cannot be edited by asking for it here.
 */
async function toggleOnComment(
  commentId: number,
  issueId: number,
  index: number,
  checked: boolean,
  expected: boolean | undefined,
  mayEdit: (authorId: number) => boolean,
) {
  const comment = await db
    .selectFrom('issue_comments')
    .select(['id', 'body', 'author_id'])
    .where('id', '=', commentId)
    .where('commentable_type', '=', 'issue')
    .where('commentable_id', '=', issueId)
    .executeTakeFirst()

  if (!comment)
    return response.json({ error: 'No such comment' }, 404)

  if (!mayEdit(Number(comment.author_id)))
    return response.json({ error: 'Only the author or a maintainer can tick these tasks' }, 403)

  const result = toggleTask(String(comment.body ?? ''), index, checked, expected)
  if (!result.ok)
    return response.json({ error: result.error }, 409)

  if (result.changed) {
    await db
      .updateTable('issue_comments')
      .set({ body: result.source })
      .where('id', '=', commentId)
      .execute()
  }

  // Deliberately not marked as edited: `edited_at` means somebody rewrote what
  // was said, and a ticked box is not that.
  return response.json({ comment_id: commentId, index, checked, changed: result.changed })
}
