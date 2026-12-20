import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { authorizeRepository } from '../Repo/authorize'
import { recountComments } from '../Repo/counters'
import { coerced } from '../inputs'
import { refuse, succeed } from '../Support/forge'

/**
 * Delete a comment.
 *
 * A real delete, not a tombstone. A comment is usually deleted because it
 * should not have been posted - a leaked credential, someone's address - and
 * leaving "this comment was deleted" in place with the content still in the
 * database is not a delete, it is a promise.
 *
 * The count on the issue moves with it, or the conversation claims a comment
 * that is not there.
 */
export default new Action({
  name: 'DeleteComment',
  description: 'Delete a comment on an issue or pull request',
  method: 'DELETE',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    owner: { rule: schema.string() },
    repo: { rule: schema.string() },
    comment_id: { rule: coerced },
  },

  async handle(request: RequestInstance) {
    const auth = await authorizeRepository(request, 'repository:read')
    if (!auth.ok)
      return refuse(request, auth.error, auth.status)

    const { repository, user, can } = auth.context
    if (!user)
      return refuse(request, 'Unauthenticated', 401)

    const commentId = Number(request.get('comment_id'))
    // Conversation comments only: an imported pull request comment's
    // `commentable_id` is a `pull_requests` id, and reading it as an issue id
    // let a comment in another repository be deleted - and recounted against
    // the wrong issue. See `UpdateCommentAction`.
    const comment = await db
      .selectFrom('issue_comments')
      .select(['id', 'author_id', 'commentable_id'])
      .where('id', '=', commentId)
      .where('commentable_type', '=', 'issue')
      .executeTakeFirst()

    if (!comment)
      return refuse(request, 'No such comment', 404)

    // Confirmed against this repository, so a comment id from elsewhere is not
    // deletable by someone with rights here.
    const issue = await db
      .selectFrom('issues')
      .select(['id', 'repository_id'])
      .where('id', '=', Number(comment.commentable_id))
      .executeTakeFirst()

    if (!issue || Number(issue.repository_id) !== Number(repository.id))
      return refuse(request, 'No such comment', 404)

    // A delete is a write on the author path too: what the author may do to
    // their own comment is what they may do by commenting, asked of the person
    // and the token both, and never on an archived repository. See
    // `UpdateCommentAction`.
    if (repository.is_archived)
      return refuse(request, 'This repository is archived. Unarchive it to make changes.', 409)

    const isAuthor = Number(comment.author_id) === user.id
    if (!can('issue:edit-any') && !(isAuthor && can('issue:comment')))
      return refuse(request, 'Forbidden', 403)

    await db.deleteFrom('issue_comments').where('id', '=', Number(comment.id)).execute()

    await recountComments(Number(issue.id))

    return succeed(request, { id: Number(comment.id), deleted: true }, 'Comment deleted')
  },
})
