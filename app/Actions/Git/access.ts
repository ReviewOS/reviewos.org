import type { AuthenticatedToken } from '../Tokens/authenticate'
import type { PushActor } from './protection'
import { canOnRepository, repositoryPermissionFor, type RepositoryPermission, type RepositoryVisibility } from '../../Permissions'
import { tokenAllows, tokenReaches } from '../../TokenScopes'
import { authenticateToken } from '../Tokens/authenticate'
import { effectiveTeamsFor, teamPermissionsOn } from '../Team/resolve'
import { repositoryPath } from './storage'

/**
 * Deciding whether a git request may proceed.
 *
 * The wire protocol has no session: a client sends HTTP basic auth with a
 * personal access token, or nothing at all. So this is separate from the
 * session-based checks the JSON API uses, even though both end at the same
 * permission functions.
 */

export interface GitRepositoryRow {
  id: number
  name: string
  owner_type: 'user' | 'organization'
  owner_id: number
  visibility: RepositoryVisibility
  is_archived: boolean
  default_branch: string
  disk_path: string
  /** Carried so a fork can inherit it. Never used by the wire protocol. */
  description: string
  /**
   * The project's own site, for the About panel.
   *
   * On this row for the reason every other field here is: this projection is
   * how a *page* reaches a repository, and a column left off it reads as
   * `undefined` at every use site with no error - which is how the merge
   * settings above were configurable and silently inert for months.
   */
  homepage: string
  /** The repository this one was forked from, when it was. */
  parent_id: number | null
  /**
   * The merge settings, carried because everything that merges reads its
   * repository through here. They were once left off this row, and the merge
   * action read `undefined` for all of them - which `allowedStrategies` and
   * `deleteOnMerge` treat as permissive, so the per-repository strategy
   * restrictions and delete-on-merge were configurable and silently inert.
   */
  allow_merge_commit: boolean | null
  allow_squash_merge: boolean | null
  allow_rebase_merge: boolean | null
  default_merge_strategy: string | null
  delete_branch_on_merge: boolean | null
  /**
   * Whether a machine account's approval counts toward required approvals.
   *
   * On this row for exactly the reason the comment above describes: the merge
   * action reads its repository through here, and a column left off reads as
   * `undefined`, which the approval rule would treat as "do not count" - the
   * safe direction, but silently inert for a repository that had opted in.
   */
  count_machine_approvals: boolean | null
}

/** A name as a `LIKE` pattern that matches only itself, in any case. */
function sameName(name: string): string {
  return name.replace(/[\\%_]/g, character => `\\${character}`)
}

/**
 * Look up a repository by the owner handle and name in a git URL.
 *
 * Whatever case the URL is in: handles are stored lowercase, and a repository
 * keeps the capitals its owner gave it. MySQL's collation compares both without
 * case. Postgres compares bytes, so `/Acme/widgets` was a 404 there for the
 * repository `/acme/Widgets` serves.
 */
export async function findRepositoryByPath(owner: string, name: string): Promise<GitRepositoryRow | null> {
  owner = owner.toLowerCase()

  const ownerRow = await db.selectFrom('users').select(['id']).where('handle', '=', owner).executeTakeFirst()

  let ownerType: 'user' | 'organization' = 'user'
  let ownerId = ownerRow ? Number(ownerRow.id) : 0

  if (!ownerRow) {
    const org = await db.selectFrom('organizations').select(['id']).where('handle', '=', owner).executeTakeFirst()
    if (!org)
      return null
    ownerType = 'organization'
    ownerId = Number(org.id)
  }

  const owned = () => db
    .selectFrom('repositories')
    .select([
      'id',
      'name',
      'owner_type',
      'owner_id',
      'visibility',
      'is_archived',
      'default_branch',
      'disk_path',
      'description',
      'homepage',
      'parent_id',
      'allow_merge_commit',
      'allow_squash_merge',
      'allow_rebase_merge',
      'default_merge_strategy',
      'delete_branch_on_merge',
      'count_machine_approvals',
    ])
    .where('owner_type', '=', ownerType)
    .where('owner_id', '=', ownerId)

  // The exact name first. It is what nearly every caller has, it is the unique
  // index, and on Postgres an owner may have both `Widgets` and `widgets`.
  const repository = await owned().where('name', '=', name).executeTakeFirst()
    ?? await owned().whereILike('name', sameName(name)).orderBy('id', 'asc').executeTakeFirst()

  if (!repository)
    return null

  return {
    id: Number(repository.id),
    name: String(repository.name),
    owner_type: repository.owner_type as 'user' | 'organization',
    owner_id: Number(repository.owner_id),
    visibility: repository.visibility as RepositoryVisibility,
    is_archived: Boolean(repository.is_archived),
    default_branch: String(repository.default_branch),
    disk_path: String(repository.disk_path),
    description: repository.description ? String(repository.description) : '',
    homepage: repository.homepage ? String(repository.homepage) : '',
    parent_id: repository.parent_id === null || repository.parent_id === undefined ? null : Number(repository.parent_id),
    /*
     * Nulls pass through: a row written before the columns existed reads as
     * allowing everything, and `allowedStrategies` knows that rule. Anything
     * that is neither a boolean nor null is read as null for the same reason -
     * a value this cannot make sense of must not read as a *decision*.
     */
    allow_merge_commit: flag(repository.allow_merge_commit),
    allow_squash_merge: flag(repository.allow_squash_merge),
    allow_rebase_merge: flag(repository.allow_rebase_merge),
    default_merge_strategy: repository.default_merge_strategy ? String(repository.default_merge_strategy) : null,
    delete_branch_on_merge: flag(repository.delete_branch_on_merge),
    count_machine_approvals: flag(repository.count_machine_approvals),
  }
}

/**
 * A nullable boolean column, as the row actually carries it.
 *
 * SQLite answers 0/1, Postgres answers a boolean, and a column added by a later
 * migration is null on every older row. Null stays null - it means "this
 * repository never said" - and everything else becomes the boolean it stands
 * for.
 */
function flag(value: unknown): boolean | null {
  if (value === null || value === undefined)
    return null

  return typeof value === 'boolean' ? value : Boolean(Number(value))
}

/**
 * Authenticate an HTTP basic header against an access token.
 *
 * Password login is deliberately not accepted over git: a password typed into a
 * git remote ends up in shell history, in `.git/config`, and in whatever
 * credential helper is installed. A token can be scoped and revoked.
 *
 * Returns the token rather than only the user, because a token's own grants
 * decide whether it may fetch or push, and answering with a user id alone would
 * hand a read-only token push access as soon as its owner had it.
 */
export async function tokenFromBasicAuth(header: string | null): Promise<AuthenticatedToken | null> {
  if (!header?.startsWith('Basic '))
    return null

  let decoded: string
  try {
    decoded = atob(header.slice('Basic '.length))
  }
  catch {
    return null
  }

  const separator = decoded.indexOf(':')
  if (separator === -1)
    return null

  // git sends the token as the password, with any username. The username is
  // conventionally the handle or a placeholder and is not checked: the token
  // already names its owner, and treating the username as meaningful would let
  // a correct token fail for a cosmetic reason.
  const token = decoded.slice(separator + 1)
  if (!token)
    return null

  const result = await authenticateToken(token)

  return result.ok ? result.token : null
}

/** The password half of a basic auth header, which is where git puts a token. */
export function basicAuthSecret(header: string | null): string {
  if (!header?.startsWith('Basic '))
    return ''

  try {
    const decoded = atob(header.slice('Basic '.length))
    const separator = decoded.indexOf(':')
    return separator === -1 ? '' : decoded.slice(separator + 1)
  }
  catch {
    return ''
  }
}

/** The user behind a basic auth header, when only the identity is needed. */
export async function userFromBasicAuth(header: string | null): Promise<number | null> {
  const token = await tokenFromBasicAuth(header)

  return token ? token.userId : null
}

/** Every grant a user holds on a repository, before they are combined. */
export interface RepositoryGrants {
  collaboratorPermission: RepositoryPermission | null
  organizationRole: 'owner' | 'admin' | 'member' | null
  teamPermissions: RepositoryPermission[]
  isSiteAdmin: boolean
}

/**
 * Whether this person satisfies the organization's two-factor requirement.
 *
 * True when the organization does not require one, which is the common case and
 * costs a single column read on a query the caller was making anyway.
 *
 * A database that will not answer is treated as *satisfied*. The alternative -
 * failing closed on a read error - would take an organization's entire access
 * away on a transient fault, and this check is a policy rather than the
 * authentication itself: the person has still proved who they are.
 */
async function holdsRequiredFactor(organizationId: number, userId: number): Promise<boolean> {
  try {
    const organization = await db
      .selectFrom('organizations')
      .select(['require_two_factor'])
      .where('id', '=', organizationId)
      .executeTakeFirst()

    if (!organization?.require_two_factor)
      return true

    const user = await db
      .selectFrom('users')
      .select(['two_factor_enabled'])
      .where('id', '=', userId)
      .executeTakeFirst()

    if (user?.two_factor_enabled)
      return true

    // A passkey is a second factor too, and the stronger one: an account whose
    // only factor is a passkey is asked for it at every sign-in. Same rule as
    // `satisfiesOrganizationFactor`, which the web side uses.
    const passkey = await db
      .selectFrom('passkeys')
      .select(['id'])
      .where('user_id', '=', userId)
      .executeTakeFirst()

    return Boolean(passkey)
  }
  catch {
    return true
  }
}

/** The permissions a user holds on a repository, from every source. */
export async function permissionOn(repository: Pick<GitRepositoryRow, 'id' | 'owner_type' | 'owner_id'>, userId: number | null): Promise<RepositoryGrants> {
  if (userId === null)
    return { collaboratorPermission: null, organizationRole: null, teamPermissions: [], isSiteAdmin: false }

  const collaborator = await db
    .selectFrom('repo_collaborators')
    .select(['permission'])
    .where('repository_id', '=', repository.id)
    .where('user_id', '=', userId)
    .executeTakeFirst()

  let organizationRole: 'owner' | 'admin' | 'member' | null = null
  // Whether this person may receive anything through the organization at all:
  // an accepted member, holding any factor it requires. Teams are asked only
  // when this is true.
  let organizationStanding = false
  if (repository.owner_type === 'organization') {
    /*
     * Accepted memberships only, as `organizationRoleOf` has always read it.
     *
     * This query had no `joined_at` filter, so a pending invitation carried its
     * role into every repository the organization owned from the moment it was
     * sent: invite somebody as an admin and they could administer everything
     * before - or without ever - accepting. `organizationRoleOf` refused that;
     * this, the one that decides repository access, did not.
     */
    const membership = await db
      .selectFrom('org_members')
      .select(['role'])
      .where('organization_id', '=', repository.owner_id)
      .where('user_id', '=', userId)
      .whereNotNull('joined_at')
      .executeTakeFirst()
    organizationRole = (membership?.role as 'owner' | 'admin' | 'member' | undefined) ?? null

    /*
     * An organization that requires a second factor withholds the role from
     * members who do not hold one.
     *
     * Enforced here, where the role is derived, rather than at each of the
     * dozens of places that ask what somebody may do - the one that gets
     * written without the check is the one somebody finds.
     *
     * **The role is withheld, not the sign-in.** They can still sign in, still
     * see their own account, and still turn the factor on, which is the whole
     * point: blocking the sign-in locks somebody out of the page where they
     * would fix it, and a requirement like that gets switched off again within
     * a week.
     */
    if (organizationRole)
      organizationRole = await holdsRequiredFactor(Number(repository.owner_id), userId) ? organizationRole : null

    organizationStanding = organizationRole !== null
  }

  const user = await db.selectFrom('users').select(['is_admin']).where('id', '=', userId).executeTakeFirst()

  /*
   * What this person's teams reach.
   *
   * This was hard-coded to `[]`. `repositoryPermissionFor` has always unioned
   * these into its answer, so the rule existed and the branch had never once
   * been reached with a value in it - a team was a list of names with no effect
   * on access at all.
   *
   * Teams are scoped to the organization that owns the repository. A team
   * elsewhere cannot grant anything here, and a personal repository has no
   * organization, so it has no team grants either.
   *
   * **And only to somebody who stands in that organization.** Team grants were
   * unioned with no membership check, so somebody removed from an
   * organization kept everything their teams reached - removal deleted the
   * membership and left the team seats - and a member withheld their role for
   * want of a required second factor got the same access back through a team.
   * The role and the teams are one standing, granted and withheld together.
   */
  const teamIds = organizationStanding
    ? await effectiveTeamsFor(userId, Number(repository.owner_id))
    : []

  const teamPermissions = await teamPermissionsOn(Number(repository.id), teamIds)

  return {
    collaboratorPermission: (collaborator?.permission as RepositoryPermission | undefined) ?? null,
    organizationRole,
    teamPermissions,
    isSiteAdmin: Boolean(user?.is_admin),
  }
}

/**
 * Whether this request may run this git service.
 *
 * When a token authenticated the request, the answer is the intersection of what
 * its owner may do and what the token was granted. A token is an upper bound and
 * never a widening, so a read-only token belonging to a maintainer still cannot
 * push, and a token scoped to two repositories cannot touch a third.
 */
export async function mayUseService(
  repository: GitRepositoryRow,
  userId: number | null,
  service: 'upload-pack' | 'receive-pack',
  token?: AuthenticatedToken | null,
): Promise<boolean> {
  // An archived repository is readable and frozen. Refusing the push here means
  // the client is told, rather than the hook rejecting every ref one by one.
  if (service === 'receive-pack' && repository.is_archived)
    return false

  const ability = service === 'upload-pack' ? 'repository:read' : 'repository:push'

  if (token) {
    if (token.userId !== userId)
      return false

    if (!tokenReaches(token.reach, repository))
      return false

    if (!tokenAllows(token.grants, ability))
      return false
  }

  const grants = await permissionOn(repository, userId)

  return canOnRepository({
    userId,
    visibility: repository.visibility,
    ownerUserId: repository.owner_type === 'user' ? repository.owner_id : null,
    ...grants,
  }, ability)
}

/** Absolute path to a repository on disk, or null if it does not resolve. */
export function diskPathFor(owner: string, name: string): string | null {
  const resolved = repositoryPath(owner, name)
  return resolved.ok ? resolved.path! : null
}

/**
 * The same, but ready to be served.
 *
 * `diskPathFor` answers where a repository *would* live and is right for
 * anything that is about to create one, move one aside, or report a path.
 * Anything about to hand the path to git for a **read or a write** asks here
 * instead, because from phase 18c a repository that is not on this node is an
 * ordinary state rather than a 404: `ensureLocal` materializes it from the
 * checkpoint and the write-ahead log first.
 *
 * On a single-node instance with the log off - the default - this is
 * `diskPathFor` plus a check that `HEAD` exists, which is what it has always
 * effectively been.
 */
export async function servablePathFor(owner: string, name: string): Promise<string | null> {
  const { ensureLocal } = await import('./storage')
  const local = await ensureLocal(owner, name)

  return local.ok ? local.path! : null
}

/**
 * Who is pushing, for the branch rules that care.
 *
 * Two of them do. `enforce_admins` needs to know whether this person could have
 * removed the rule instead of pushing past it, and `push_restrictions` needs
 * the handle and the team slugs it matches against.
 *
 * Everything here is read at push time rather than carried on the credential,
 * because both answers change without the credential changing: somebody removed
 * from a team keeps their token, and a token issued to an admin outlives the
 * admin. A rule decided from a stale copy of either is a rule that applies to
 * the wrong person.
 *
 * A database that will not answer produces the least privileged actor rather
 * than a throw - not an admin, in no teams - so the failure is a rule that
 * still applies rather than a push that lands unchecked.
 */
export async function pushActorFor(repository: GitRepositoryRow, userId: number | null): Promise<PushActor | null> {
  if (userId === null)
    return null

  const unknown: PushActor = { userId, handle: null, isAdmin: false, teams: [] }

  try {
    const grants = await permissionOn(repository, userId)

    const permission = repositoryPermissionFor({
      userId,
      visibility: repository.visibility,
      ownerUserId: repository.owner_type === 'user' ? repository.owner_id : null,
      ...grants,
    })

    const user = await db
      .selectFrom('users')
      .select(['handle'])
      .where('id', '=', userId)
      .executeTakeFirst()

    /*
     * The teams, by slug rather than by id.
     *
     * `effectiveTeamsFor` already walks the parent chain, so somebody in a
     * child team is in its parents too - which is what a restriction naming the
     * parent means to whoever wrote it.
     *
     * **Only for somebody who stands in the organization**, the same standing
     * `permissionOn` grants teams under: an accepted member holding any factor
     * the organization requires. `organizationRole` is null exactly when that
     * standing is missing. Without this, a member withheld their role for want
     * of a second factor - who can still push as a direct collaborator - kept
     * every team seat here, and a restriction naming one of those teams let
     * them onto a branch their standing did not reach.
     */
    const teamIds = repository.owner_type === 'organization' && grants.organizationRole !== null
      ? await effectiveTeamsFor(userId, Number(repository.owner_id))
      : []

    const teams = teamIds.length === 0
      ? []
      : await db
          .selectFrom('teams')
          .select(['slug'])
          .where('id', 'in', teamIds)
          .execute()

    return {
      userId,
      handle: user?.handle ? String(user.handle).toLowerCase() : null,
      isAdmin: permission === 'admin',
      teams: teams.map(row => String(row.slug ?? '').toLowerCase()).filter(Boolean),
    }
  }
  catch {
    return unknown
  }
}
