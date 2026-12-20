import type { RepositoryAbility } from '../../Permissions'
import { Action } from '@stacksjs/actions'
import { apiError } from '../../Api/errors'
import { isTerminal, view } from '../../Api/operations'
import { canOnRepository } from '../../Permissions'
import { tokenAllows, tokenReaches } from '../../TokenScopes'
import { permissionOn } from '../Git/access'
import { currentActor } from '../Identity/lookup'
import { fineGrainedToken } from '../Repo/authorize'
import { coerced } from '../inputs'

/**
 * What it took to start each kind of operation, on its subject.
 *
 * Cancelling work somebody else's credential started needs the same power that
 * starting it did, so the two cannot drift: a kind is listed here with the
 * ability its start endpoint checks. A kind missing from the list cannot be
 * cancelled by a token that did not start it, which is the safe direction to
 * be wrong in.
 */
const START_ABILITY: Record<string, { subject: 'repository', ability: RepositoryAbility }> = {
  'mirror.sync': { subject: 'repository', ability: 'repository:settings' },
}

/**
 * Ask an operation to stop.
 *
 * **The same token authority that created it, and not merely the same person.**
 * A person cancelling from their browser what their own token started is fine;
 * one token cancelling another's work is not, and the difference matters
 * precisely because agents now hold tokens. Two agents on one account should
 * not be able to stop each other, and a read-scoped token should not be able to
 * stop anything.
 *
 * A request rather than an act. The work is running somewhere else and notices
 * at its next checkpoint, so this records that a stop was asked for and answers
 * with the operation still in its current state. Reporting `cancelled`
 * immediately would be the one lie a status endpoint must not tell.
 */
export default new Action({
  name: 'CancelOperation',
  description: 'Ask a long-running operation to stop',
  method: 'POST',

  validations: {
    id: { rule: coerced },
  },

  async handle(request: RequestInstance) {
    // `currentActor`, not `currentUser`: an operation is not itself a
    // repository, and `currentUser` refuses to resolve a fine-grained token on
    // purpose. Where a token's grants do matter - stopping work it did not
    // start - they are applied below, against the operation's subject.
    const { user, token } = await currentActor(request)
    if (!user)
      return apiError('unauthenticated', 'Not signed in')

    const id = String(request.get('id') ?? '').trim()
    if (!id)
      return apiError('missing_field', 'An operation id is required', { field: 'id' })

    const row = await db
      .selectFrom('operations')
      .selectAll()
      .where('uuid', '=', id)
      .executeTakeFirst()

    if (!row || Number(row.actor_id ?? 0) !== user.id)
      return apiError('not_found', 'No such operation')

    /*
     * The authority check, and the reason this endpoint is not two lines.
     *
     * An operation started by a token may be cancelled by that token, or by its
     * owner working through a session - a person should be able to stop their
     * own agent. It may not be cancelled by a *different* token, even one on the
     * same account.
     *
     * Work started from a session has no token, and a session of that person
     * may stop it: there is no second party to protect. A *token* may stop it
     * only when it carries the power that started it, on the same subject.
     * This used to let any token of the account through, because the check
     * only fired when the operation had a token of its own - so a read-scoped
     * token could stop a sync somebody started in the browser, which is the
     * thing the paragraph at the top says it must not do.
     */
    const startedByToken = Number(row.access_token_id ?? 0)
    const callingToken = token?.tokenId ?? null

    if (startedByToken && callingToken && callingToken !== startedByToken) {
      return apiError('forbidden', 'This operation was started by a different token', {
        fix: 'Cancel it with the token that started it, or from a signed-in session.',
      })
    }

    if (!startedByToken && callingToken && !await tokenMayStop(request, row, user.id)) {
      return apiError('forbidden', 'This token does not carry the permission that started this operation', {
        fix: 'Cancel it from a signed-in session, or with a token that could have started it.',
      })
    }

    // Already stopped. Answered rather than refused: a client retrying a cancel
    // it already sent wants to hear that it worked, and a 409 here would send
    // it looking for a problem that is not there.
    if (isTerminal(String(row.status)))
      return response.json({ operation: view(row) })

    const at = new Date().toISOString()

    await db
      .updateTable('operations')
      .set({ cancel_requested_at: at })
      .where('id', '=', Number(row.id))
      .execute()

    /*
     * Queued work stops here, because nothing has picked it up: there is no
     * checkpoint to wait for, and leaving it `queued` with a cancel pending
     * would have a client polling something that will never move.
     *
     * **Only if it is still queued when the write lands.** The status above
     * was read a moment ago and a worker may have claimed the row since - its
     * `markRunning` moves `queued` to `running` - so an unconditional write
     * would mark running work cancelled while it carried on. Conditional on
     * `queued`, the loser of that race changes nothing, and the cancel request
     * already recorded is what the worker sees at its next checkpoint.
     */
    if (String(row.status) === 'queued') {
      const stopped = await db
        .updateTable('operations')
        .set({ status: 'cancelled', finished_at: at })
        .where('id', '=', Number(row.id))
        .where('status', '=', 'queued')
        .executeTakeFirst()

      if (Number(stopped?.numUpdatedRows ?? 0) > 0)
        return response.json({ operation: view({ ...row, status: 'cancelled', finished_at: at, cancel_requested_at: at }) })

      const now = await db
        .selectFrom('operations')
        .selectAll()
        .where('id', '=', Number(row.id))
        .executeTakeFirst()

      return response.json({ operation: view(now ?? { ...row, cancel_requested_at: at }) })
    }

    return response.json({ operation: view({ ...row, cancel_requested_at: at }) })
  },
})

/**
 * Whether a token that did not start this operation may stop it anyway.
 *
 * The same two halves `authorizeRepository` applies: the person must hold the
 * ability on the subject, and the token must reach the subject and carry the
 * ability. A grant is an upper bound, never a widening, so either half failing
 * is a refusal.
 */
async function tokenMayStop(request: any, row: any, userId: number): Promise<boolean> {
  const needed = START_ABILITY[String(row.kind ?? '')]
  if (!needed || String(row.subject_type ?? '') !== needed.subject)
    return false

  const presented = await fineGrainedToken(request)
  if (!presented || presented === 'rejected')
    return false

  const repository = await db
    .selectFrom('repositories')
    .selectAll()
    .where('id', '=', Number(row.subject_id ?? 0))
    .executeTakeFirst()

  if (!repository)
    return false

  if (!tokenReaches(presented.reach, { id: Number(repository.id), owner_type: repository.owner_type as 'user' | 'organization', owner_id: Number(repository.owner_id) }))
    return false

  if (!tokenAllows(presented.grants, needed.ability))
    return false

  const grants = await permissionOn(repository as any, userId)

  return canOnRepository({
    userId,
    visibility: repository.visibility as any,
    ownerUserId: repository.owner_type === 'user' ? Number(repository.owner_id) : null,
    ...grants,
  }, needed.ability)
}
