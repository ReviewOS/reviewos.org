import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { authorizeRepository } from '../Repo/authorize'
import { recordCrossReferences } from './crossReferences'
import { coerced } from '../inputs'
import { refuse, succeed } from '../Support/forge'
import { BODY_TOO_LONG, bodyTooLong } from '../Markdown/limits'

/**
 * Edit a comment.
 *
 * `edited_at` and `edited_by_id` are stamped rather than the change being made
 * quietly: a conversation people are relying on has to show when a message
 * stopped saying what it said, and by whom when it was not the author.
 *
 * Serves issues and pull requests, like the comment endpoint it edits.
 */
export default new Action({
  name: 'UpdateComment',
  description: 'Edit a comment on an issue or pull request',
  method: 'PUT',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    owner: { rule: schema.string() },
    repo: { rule: schema.string() },
    body: { rule: schema.string() },
    comment_id: { rule: coerced },
  },

  async handle(request: RequestInstance) {
    const auth = await authorizeRepository(request, 'repository:read')
    if (!auth.ok)
      return refuse(request, auth.error, auth.status)

    const { repository, user, can } = auth.context
    if (!user)
      return refuse(request, 'Unauthenticated', 401)

    const body = String(request.get('body') ?? '').trim()
    if (!body)
      return refuse(request, 'A comment needs a body', 422)

    // The limit posting the comment had, so an edit cannot grow past it.
    if (bodyTooLong(body))
      return refuse(request, BODY_TOO_LONG, 422)

    const commentId = Number(request.get('comment_id'))
    /*
     * Conversation comments only. `commentable_id` means an `issues` id only
     * when the type says so: an imported pull request comment is stored against
     * `pull_requests.id`, and reading that id as an issue found whichever issue
     * happened to share the number - so a comment in another, possibly private,
     * repository was editable by anyone who could edit the issue it collided
     * with. `ReactAction` and `ToggleTaskAction` already filter this way.
     */
    const comment = await db
      .selectFrom('issue_comments')
      .select(['id', 'author_id', 'commentable_id'])
      .where('id', '=', commentId)
      .where('commentable_type', '=', 'issue')
      .executeTakeFirst()

    if (!comment)
      return refuse(request, 'No such comment', 404)

    // The comment is found by id, so its repository has to be confirmed
    // separately: without this, a comment id from another repository would be
    // editable by anyone with rights on this one.
    const issue = await db
      .selectFrom('issues')
      .select(['id', 'number', 'repository_id', 'locked', 'is_pull_request'])
      .where('id', '=', Number(comment.commentable_id))
      .executeTakeFirst()

    if (!issue || Number(issue.repository_id) !== Number(repository.id))
      return refuse(request, 'No such comment', 404)

    /*
     * The author path is a write, and is authorized as one.
     *
     * The endpoint authorizes `repository:read` so it can find the comment, and
     * only non-authors were then asked for anything more. So a token carrying
     * `contents: read` edited its owner's comments, and an archived repository
     * - frozen, by definition - took the edit. The author may edit their own
     * comment because they may comment, so that is what is asked, of the person
     * and the token both; `can` applies both.
     */
    if (repository.is_archived)
      return refuse(request, 'This repository is archived. Unarchive it to make changes.', 409)

    const isAuthor = Number(comment.author_id) === user.id
    if (!can('issue:edit-any') && !(isAuthor && can('issue:comment')))
      return refuse(request, 'Forbidden', 403)

    if (issue.locked && !can('issue:close'))
      return refuse(request, 'This conversation is locked', 423)

    await db
      .updateTable('issue_comments')
      .set({ body, edited_at: new Date().toISOString(), edited_by_id: user.id })
      .where('id', '=', Number(comment.id))
      .execute()

    // A reference added while editing is as real as one written first time.
    const references = await recordCrossReferences(
      {
        subject: {
          type: issue.is_pull_request ? 'pull_request' : 'issue',
          id: Number(issue.id),
        },
        number: Number(issue.number),
        repositoryId: Number(repository.id),
      },
      user.id,
      body,
    )

    return succeed(request, { id: Number(comment.id), body, edited: true, references }, 'Comment updated')
  },
})
