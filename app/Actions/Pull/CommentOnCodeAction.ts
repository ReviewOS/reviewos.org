import { Action } from '@stacksjs/actions'
import { refusal, spendFor } from '../../Api/token-limits'
import { schema } from '@stacksjs/validation'
import { authorizeRepository } from '../Repo/authorize'
import { suggestionIn } from './suggestions'
import { conversationLocked } from './locked'
import { DRAFT_LIMIT } from './reviewState'
import { mayComment } from '../Issue/state'
import { mentionedUserIds } from '../../Notifications/mentions'

/**
 * Start a review thread on a line, or reply to one.
 *
 * The thread records the commit and the line it was written against, alongside
 * the line it currently points at. The first pair never changes, which is what
 * lets an outdated thread still show the code it was about; the second is what
 * moves when the branch does.
 */
export default new Action({
  name: 'CommentOnCode',
  description: 'Comment on a line of a pull request diff',
  method: 'POST',

  /*
   * Declared so the OpenAPI document, and therefore the generated client, know
   * what this endpoint reads. Without a declaration the document says the
   * endpoint takes nothing, and a client generated from it cannot call it.
   *
   * **Deliberately none of them required.** The framework validates a declared
   * block before the action runs and answers in its own shape, which is not
   * phase 12's error envelope - so requiring a field here would replace this
   * action's own refusal, and its `fix` sentence, with a generic 422. The
   * declaration describes the shape; the action keeps the refusals, and for
   * input the action would have accepted the check is a no-op.
   */
  validations: {
    owner: { rule: schema.string() },
    repo: { rule: schema.string() },
    number: { rule: schema.number() },
    path: { rule: schema.string() },
    line: { rule: schema.number() },
    side: { rule: schema.enum(['left', 'right']) },
    start_line: { rule: schema.number() },
    body: { rule: schema.string() },
    thread_id: { rule: schema.number() },
  },

  async handle(request: RequestInstance) {
    const auth = await authorizeRepository(request, 'pull:review')
    if (!auth.ok)
      return response.json({ error: auth.error }, auth.status)

    const { repository, user, can } = auth.context
    if (!user)
      return response.json({ error: 'Unauthenticated' }, 401)

    // The token's hourly budget, spent before anything is written. A comment
    // costs somebody's attention, which is the thing the limit is protecting.
    const budget = await spendFor(request, 'comments')
    if (!budget.verdict.allowed)
      return refusal('comments', budget.limit, budget.verdict)

    const body = String(request.get('body') ?? '').trim()
    if (!body)
      return response.json({ error: 'A comment needs a body' }, 422)

    // The bound an unsent draft already had. A posted comment had none, so one
    // request could store, render and mail a body of any size.
    if (body.length > DRAFT_LIMIT)
      return response.json({ error: `A comment can be at most ${DRAFT_LIMIT} characters` }, 422)

    const number = Number(request.get('number'))
    const pullRequest = await db
      .selectFrom('pull_requests')
      .select(['id', 'head_sha'])
      .where('repository_id', '=', repository.id)
      .where('number', '=', number)
      .executeTakeFirst()

    if (!pullRequest)
      return response.json({ error: 'No such pull request' }, 404)

    if (!mayComment({ locked: await conversationLocked(Number(repository.id), number), isMaintainer: can('issue:close') }))
      return response.json({ error: 'This conversation is locked' }, 423)

    const replyTo = request.get('thread_id') ? Number(request.get('thread_id')) : null

    // A comment on a line is a comment on the pull request: it reaches the
    // people following it and anybody it mentions. It used to reach nobody,
    // so a reviewer's question on line 40 waited until the author happened by.
    const announce = async (): Promise<void> => {
      const { notify } = await import('../../Notifications/emit')
      await notify('comment:created', {
        actorId: user.id,
        actorHandle: user.handle,
        repositoryId: repository.id,
        owner: String(request.get('owner') ?? '').trim().toLowerCase(),
        repository: repository.name,
        subjectType: 'pull_request',
        subjectId: Number(pullRequest.id),
        number,
        mentioned: await mentionedUserIds(body),
        subscribeActor: 'participating',
      })
    }

    if (replyTo !== null) {
      const thread = await db
        .selectFrom('review_threads')
        .select(['id'])
        .where('id', '=', replyTo)
        .where('pull_request_id', '=', Number(pullRequest.id))
        .executeTakeFirst()

      // A thread id from another pull request would attach this reply to a
      // conversation the author cannot see.
      if (!thread)
        return response.json({ error: 'No such thread' }, 404)

      const reply = await db
        .insertInto('review_comments')
        .values({
          review_thread_id: replyTo,
          repository_id: Number(repository.id),
          author_id: user.id,
          body,
          suggestion: suggestionIn(body),
        })
        .returning(['id'])
        .executeTakeFirst()

      await announce()

      return response.json({ id: Number(reply?.id), thread_id: replyTo }, 201)
    }

    const path = String(request.get('path') ?? '').trim()
    const line = Number(request.get('line'))
    const side = String(request.get('side') ?? 'right')

    if (!path)
      return response.json({ error: 'A thread needs a file' }, 422)

    if (!Number.isInteger(line) || line < 1)
      return response.json({ error: 'A thread needs a line' }, 422)

    if (side !== 'left' && side !== 'right')
      return response.json({ error: 'Side must be left or right' }, 422)

    const startLine = request.get('start_line') ? Number(request.get('start_line')) : null
    // `< 1` too: a negative start was accepted and stored, and no diff has a
    // line minus three to hang the thread from.
    if (startLine !== null && (!Number.isInteger(startLine) || startLine < 1 || startLine > line))
      return response.json({ error: 'A multi-line comment must start above the line it ends on' }, 422)

    const thread = await db
      .insertInto('review_threads')
      .values({
        pull_request_id: Number(pullRequest.id),
        repository_id: Number(repository.id),
        path,
        line,
        start_line: startLine,
        side,
        original_line: line,
        original_commit_sha: pullRequest.head_sha,
        resolved: false,
        outdated: false,
      })
      .returning(['id'])
      .executeTakeFirst()

    const threadId = Number(thread?.id)

    const comment = await db
      .insertInto('review_comments')
      .values({
        review_thread_id: threadId,
        repository_id: Number(repository.id),
        author_id: user.id,
        body,
        suggestion: suggestionIn(body),
      })
      .returning(['id'])
      .executeTakeFirst()

    await announce()

    return response.json({ id: Number(comment?.id), thread_id: threadId, path, line, side }, 201)
  },
})
