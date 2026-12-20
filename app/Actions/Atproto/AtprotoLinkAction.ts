import { Action } from '@stacksjs/actions'
import { db } from '@stacksjs/database'
import { schema } from '@stacksjs/validation'

/**
 * Link, list or unlink an AT Protocol identity on your own account.
 *
 * This is the whole of the federation surface, and its smallness is the point.
 * Phase 10 chose identity portability over content federation, so there is no
 * inbox to defend and no delivery to retry: somebody proves which permanent
 * identifier is theirs, and afterwards this instance knows them by it.
 *
 * ## Linking happens in the OAuth flow, not here
 *
 * Resolution verifies that the handle and the DID document agree - which stops
 * somebody pointing a domain they own at somebody else's DID - but it does not
 * prove that the person at the keyboard controls either. An earlier version
 * linked on that weaker proof anyway, calling it the same trust model as adding
 * an email address. It was not: an email address cannot sign anybody in, and a
 * linked DID can. So this action lists and unlinks, and linking goes through
 * `POST /api/auth/atproto` while signed in, where the identity's own
 * authorization server proves who is holding it.
 */
export default new Action({
  name: 'AtprotoLink',
  description: 'List or unlink the AT Protocol identities on your own account',

  method: 'POST',

  validations: {
    operation: { rule: schema.enum(['link', 'list', 'unlink']) },
    identifier: { rule: schema.string().max(253) },
  },

  async handle(request: any) {
    // An access token cannot manage the account it was issued from, whatever
    // it carries. See `app/Actions/Tokens/guard.ts`.
    const { refuseAccessToken } = await import('../Tokens/guard')
    const tokenRefusal = await refuseAccessToken(request)
    if (tokenRefusal)
      return tokenRefusal

    const { response } = await import('@stacksjs/router')
    const { currentUser } = await import('../Identity/lookup')
    const user = await currentUser(request)

    if (!user)
      return response.json({ error: 'Sign in first.' }, 401)

    const operation = String(request.get('operation') ?? 'list')

    if (operation === 'list') {
      const rows = await db
        .selectFrom('atproto_identities')
        .select(['id', 'did', 'handle', 'pds', 'last_verified_at'])
        .where('user_id', '=', Number(user.id))
        .execute()

      return response.json({ identities: rows })
    }

    const identifier = String(request.get('identifier') ?? '').trim().toLowerCase()

    if (!identifier)
      return response.json({ error: 'Give a handle or a DID.' }, 422)

    if (operation === 'unlink') {
      // By DID rather than by row id: the caller knows the identity, and
      // scoping the delete to their own user is what stops one account
      // unlinking another's.
      await db
        .deleteFrom('atproto_identities')
        .where('user_id', '=', Number(user.id))
        .where('did', '=', identifier)
        .execute()

      return response.json({ unlinked: true, did: identifier })
    }

    /*
     * `link` is refused, and points at the flow that proves something.
     *
     * It used to resolve the identifier and bind it to whoever asked. That
     * proved the handle and the DID agree with each other and nothing about the
     * person asking, and `AtprotoCallbackAction` then signed in whoever held
     * the row: so anybody could claim somebody else's DID, and the real owner
     * signing in with it landed in the claimant's account - working, pushing,
     * pasting secrets into an account somebody else controls. It also let a
     * stranger squat an identity so its owner could never link it.
     *
     * A link now only comes from the OAuth callback, which carries the signed-in
     * user from `POST /api/auth/atproto` and the DID the identity's own
     * authorization server vouched for. Rows written by the old path before this
     * change are indistinguishable from proven ones; an operator who cares can
     * clear `atproto_identities` and have people link again.
     */
    return response.json({
      error: 'Link an identity by signing in with it: POST /api/auth/atproto while signed in, then complete the authorization.',
    }, 422)
  },
})
