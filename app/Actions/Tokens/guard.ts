import type { OrganizationAbility } from '../../Permissions'
import type { InstanceAbility } from '../../TokenScopes'
import type { AuthenticatedToken } from './authenticate'
import { tokenAllows, tokenAllowsInOrganization, tokenAllowsOnInstance, tokenReachesOrganization } from '../../TokenScopes'
import { fineGrainedToken } from '../Repo/authorize'
import { refuse } from '../Support/forge'

/**
 * What a fine-grained token may do outside a repository.
 *
 * The `auth` middleware resolves a `ros_` bearer to its owner so that every
 * JSON endpoint can answer "who", and `authorizeRepository` narrows that answer
 * back down to the token's grants and reach for anything about a repository.
 * Nothing narrowed it anywhere else. Every account and organization endpoint
 * asked `currentUser`, got the owner, and acted with the owner's full
 * authority - so a token issued with `issues: read` on one repository could
 * mint its owner an admin token, add an SSH key, turn off two-factor, or
 * delete an organization. The grant was an upper bound that nothing outside
 * the repository path ever read.
 *
 * Two answers, for the two kinds of endpoint:
 *
 * - **The account itself** - tokens, keys, second factors, passkeys, sessions,
 *   linked identities - is refused to every token, whatever it carries. These
 *   are the credentials a token is issued *from*, and there is no scope that
 *   names them because no token should hold them: one that could would let a
 *   narrow token make itself a broad one. `ApproveCliLoginAction` drew this
 *   line first; this is the same line, shared.
 * - **An organization** is decided by the organization scopes and the token's
 *   reach, the way a repository is decided by the repository scopes.
 *
 * A browser session and the framework's own token are not narrowed by either:
 * there is no grant to apply, and the person is acting as themselves.
 */

/** Whether this request presents one of this instance's access tokens, usable or not. */
export async function presentsAccessToken(request: RequestInstance): Promise<AuthenticatedToken | 'rejected' | null> {
  const token = await fineGrainedToken(request)
  if (token)
    return token

  // The header checked directly as well, so a request whose stash was cleared
  // or never written still cannot slip through as a session.
  const credential = String((request as any)?.bearerToken?.() ?? '')

  return credential.startsWith('ros_') ? 'rejected' : null
}

/**
 * Refuse an access token on an endpoint that manages the account.
 *
 * Returns the refusal to send, or null when the request carries no token and
 * the caller should carry on. 403 rather than 401: the credential is valid,
 * it is simply the wrong kind for this, and saying so tells the person to use
 * the settings page rather than to sign in again.
 */
export async function refuseAccessToken(
  request: RequestInstance,
  message = 'An access token cannot manage an account. Do this from a browser you are signed in to.',
): Promise<Response | null> {
  if (!await presentsAccessToken(request))
    return null

  return refuse(request, message, 403)
}

/**
 * Whether the token on this request permits an organization ability there.
 *
 * True when there is no token: a session is the person, and the person's own
 * role is checked by the caller. A token is an upper bound on that role, never
 * a widening, so this is asked *as well as* the role and never instead of it.
 */
export async function accessTokenAllowsInOrganization(
  request: RequestInstance,
  organizationId: number,
  ability: OrganizationAbility,
): Promise<boolean> {
  const token = await presentsAccessToken(request)
  if (!token)
    return true

  if (token === 'rejected')
    return false

  return tokenReachesOrganization(token.reach, organizationId)
    && tokenAllowsInOrganization(token.grants, ability)
}

/**
 * Whether the request may create a repository under its own account.
 *
 * A session may. A token may only when it reaches every repository and
 * carries administration write, the permission GitHub asks for the same act:
 * a token limited to two repositories, or to reading code, made one more
 * repository it then could not even see.
 */
export async function accessTokenMayCreateRepository(request: RequestInstance): Promise<boolean> {
  const token = await presentsAccessToken(request)
  if (!token)
    return true

  if (token === 'rejected')
    return false

  return token.reach.selection === 'all' && tokenAllows(token.grants, 'repository:settings')
}

/** The refusal an organization endpoint sends when the token does not permit it. */
export function refuseOrganizationToken(request: RequestInstance, ability: OrganizationAbility): Response {
  return refuse(request, `This token does not carry the organization permission ${ability} needs, or does not reach this organization`, 403)
}

/**
 * Refuse a token that does not carry an instance ability, or null to proceed.
 *
 * For the operator's endpoints. The caller has already established that the
 * owner is an administrator - a grant is a ceiling, never a promotion - so this
 * only narrows: a session passes, a token passes with the right
 * `instance_administration` level, and anything else is a 403 naming what was
 * missing.
 */
export async function refuseWithoutInstanceAbility(
  request: RequestInstance,
  ability: InstanceAbility,
): Promise<Response | null> {
  const token = await presentsAccessToken(request)
  if (!token)
    return null

  if (token !== 'rejected' && tokenAllowsOnInstance(token.grants, ability))
    return null

  return refuse(request, `This token does not carry instance_administration at the level ${ability} needs. Grant it on a new token, or sign in as an administrator.`, 403)
}
