import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { currentUser } from '../Identity/lookup'
import { presentsAccessToken } from './guard'
import { revokeAccessToken } from './issue'
import { organizationsReachedBy } from './organization'
import { refuse, succeed } from '../Support/forge'

/**
 * Revoke a token.
 *
 * The row is kept with `revoked_at` set rather than deleted, so the audit trail
 * survives: "which token did this, and when was it stopped" is a question asked
 * after something has gone wrong, and a deleted row answers it with silence.
 *
 * Revocation takes effect on the very next request, because `authenticate.ts`
 * reads this state per request and there is nothing cached in front of it.
 *
 * **An organization owner may revoke a token that reaches their repositories,
 * even though it is not theirs.** That is the point of the power: the case it
 * exists for is a contractor leaving, or a laptop lost, and in both the person
 * who can act quickly is not the person holding the token. The scope is exactly
 * what the token can reach - an owner of one organization cannot revoke a token
 * because it exists, only because it reaches them - and it is recorded with the
 * actor being somebody other than the owner, which is the one case in the audit
 * log where those differ.
 */
export default new Action({
  name: 'RevokeAccessToken',
  description: 'Revoke an access token',
  method: 'DELETE',

  /*
   * Declared here so the reference lists them and the validator enforces them
   * from the same object. Read against the handler rather than the field name:
   * a declared rule is enforced, so a wrong one turns an ordinary request into
   * a 422.
   */
  validations: {
    id: { rule: schema.number().required() },
    reason: { rule: schema.string() },
  },

  responses: {
    200: { description: 'Revoked. The token stops working immediately, and the reason is kept for the audit log.' },
    401: { description: 'Unauthenticated.' },
    403: { description: 'Not yours to revoke.' },
    404: { description: 'No such token.' },
  },

  async handle(request: RequestInstance) {
    const user = await currentUser(request)
    if (!user)
      return refuse(request, 'Unauthenticated', 401)

    const id = Number(request.get('id'))
    if (!Number.isInteger(id) || id <= 0)
      return refuse(request, 'A token id is required', 422)

    /*
     * A token may revoke itself and nothing else.
     *
     * Revoking itself is how a script that is done, or a command line signing
     * out, puts its credential down, and it can only ever reduce access. Any
     * other token is its owner's to manage - and, through the administrator
     * branch below, an organization's - so a narrow token that could revoke
     * them could take down its owner's deployments and every token in an
     * organization its owner administers. See `guard.ts`.
     */
    const presented = await presentsAccessToken(request)
    if (presented && (presented === 'rejected' || presented.tokenId !== id))
      return refuse(request, 'An access token can revoke only itself. Manage other tokens from a browser you are signed in to.', 403)

    const token = await db
      .selectFrom('access_tokens')
      .select(['id', 'user_id', 'prefix', 'revoked_at'])
      .where('id', '=', id)
      .executeTakeFirst()

    if (!token)
      return refuse(request, 'No such token', 404)

    const ownerId = Number(token.user_id)
    const mine = ownerId === user.id

    /*
     * Which of this owner's organizations the caller administers *and* the
     * token reaches. Both halves: administering an organization the token
     * cannot touch is not a reason, and a token reaching an organization the
     * caller does not administer is not their business.
     */
    const asAdministrator = mine ? [] : await organizationsReachedBy(Number(token.id), user.id)

    // A token belonging to somebody else, that reaches nothing the caller
    // administers, is reported as missing rather than forbidden - for the same
    // reason a private repository is: the alternative confirms a given id
    // exists, and token ids are small integers.
    if (!mine && asAdministrator.length === 0)
      return refuse(request, 'No such token', 404)

    if (token.revoked_at)
      return succeed(request, { id, revoked_at: token.revoked_at, already_revoked: true }, 'That token was already revoked')

    const reason = String(request.get('reason') ?? '').trim() || null

    // Shared with `buddy token:revoke`, so both record the same audit line.
    const revoked = await revokeAccessToken({
      id,
      ownerId,
      prefix: token.prefix ? String(token.prefix) : null,
      actorId: user.id,
      reason,
      detail: {
        // The interesting distinction on this row, and the reason it is worth
        // reading months later: somebody's token being stopped by somebody else.
        by_owner: mine,
        ...(mine ? {} : { as_administrator_of: asAdministrator }),
      },
    })

    return succeed(request, {
      id,
      revoked_at: revoked.revokedAt,
      already_revoked: revoked.alreadyRevoked,
      ...(mine ? {} : { revoked_as_administrator: true }),
    }, 'Token revoked')
  },
})
