/**
 * What a token is allowed to do.
 *
 * There is one kind of token here and it is fine-grained. The reason is written
 * out in the roadmap, but the short version is that GitHub's `packages:read`
 * cannot be granted by a fine-grained token, so anyone who needs it is issued a
 * classic token carrying every scope on the account across every repository.
 * The narrow path does not work, so the wide one gets used, and a permission
 * list with a hole in it becomes a security problem.
 *
 * The rule that prevents that here is mechanical rather than cultural: every
 * ability in `Permissions.ts` maps to a token scope and a level in this file,
 * and a test fails if one does not. Adding a capability without a way to grant
 * it to a token is a build failure, not a review comment.
 *
 * Scopes are deliberately coarser than abilities. A person setting up a token
 * thinks "let it read code and comment on pull requests", not in terms of
 * eighteen separate verbs, and a permission screen nobody can read gets
 * answered with "all of them".
 *
 * Pure, no database, same as `Permissions.ts`. A token grant is only ever an
 * upper bound: the effective answer is this AND what the user themselves can
 * do, which is why `effectiveCan` takes both.
 */

import type { OrganizationAbility, RepositoryAbility } from './Permissions'

export const TOKEN_LEVELS = ['read', 'write', 'admin'] as const
export type TokenLevel = typeof TOKEN_LEVELS[number]

export const REPOSITORY_SCOPES = [
  'contents',
  'wiki',
  'projects',
  'packages',
  'issues',
  'pull_requests',
  'webhooks',
  'administration',
  // Reporting checks and coverage, separate from permission to push code -
  // the fine-grained rule phase 09 names, honoured from the first reporter.
  'checks',
  /*
   * The pipelines surface, and separate from `checks` on purpose.
   *
   * `checks` is for a reporter: something outside that publishes a verdict about
   * a commit. `actions` is for the control plane: reading runs, starting them,
   * stopping them, and - at `admin` - turning a workflow off. A token issued to
   * an external CI so it can post results has no business dispatching runs on
   * the instance's own machines, and until these were one scope it could.
   */
  'actions',
  /*
   * What the machines printed, which is not the same as what they did.
   *
   * A log carries paths, environment, failed assertions and whatever a step
   * decided to echo; redaction covers the secrets this instance knows and
   * cannot cover one a script assembled. "Let this bot watch my builds" and
   * "let this bot read every line my builds produced" are different sentences,
   * so they are different scopes.
   */
  'actions_logs',
] as const
export type RepositoryScope = typeof REPOSITORY_SCOPES[number]

/**
 * Scopes that are about the instance rather than about one repository.
 *
 * The fleet is the case that forced this. Pools, queues, drains and runner
 * registration belong to nobody's repository - they belong to the machines -
 * and until now a token belonging to an instance administrator could drive all
 * of it while carrying only `issues: read`, because the fleet endpoint asked
 * who the person was and never what the credential was for. A scope that no
 * repository grant implies is the only way "let this script drain a queue" can
 * be said without also saying "and read every private repository here".
 */
export const INSTANCE_SCOPES = [
  'fleet',
  // The operator's own surface: instance statistics, accounts, settings,
  // deprovisioning. Separate from `fleet` because draining a queue and
  // demoting an administrator are not the same trust.
  'instance_administration',
] as const
export type InstanceScope = typeof INSTANCE_SCOPES[number]

export const ORGANIZATION_SCOPES = [
  'members',
  'organization_administration',
  'billing',
] as const
export type OrganizationScope = typeof ORGANIZATION_SCOPES[number]

export type TokenScope = RepositoryScope | OrganizationScope | InstanceScope

export interface TokenRequirement<Scope extends TokenScope> {
  scope: Scope
  level: TokenLevel
}

/**
 * What each repository ability needs from a token.
 *
 * `pull:merge` sits under `contents` rather than `pull_requests` because
 * merging moves a branch. A token that may open and review pull requests but
 * not write code should not be able to land one.
 */
export const REPOSITORY_ABILITY_SCOPES = {
  'repository:read': { scope: 'contents', level: 'read' },
  'repository:push': { scope: 'contents', level: 'write' },
  'wiki:read': { scope: 'wiki', level: 'read' },
  'wiki:write': { scope: 'wiki', level: 'write' },
  'project:read': { scope: 'projects', level: 'read' },
  'project:manage': { scope: 'projects', level: 'write' },
  'project:move': { scope: 'projects', level: 'write' },
  'package:read': { scope: 'packages', level: 'read' },
  'package:publish': { scope: 'packages', level: 'write' },
  'pull:merge': { scope: 'contents', level: 'write' },
  'check:report': { scope: 'checks', level: 'write' },

  /*
   * The five separable pipeline powers phase 15 asks for. Reading runs, reading
   * logs, and dispatching are three of them; managing workflows is the fourth
   * and sits at `admin` because disabling one is how a required check quietly
   * stops appearing. Administering pools is the fifth and is not a repository
   * power at all - it is `INSTANCE_ABILITY_SCOPES` below.
   */
  'workflow:read': { scope: 'actions', level: 'read' },
  'workflow:logs': { scope: 'actions_logs', level: 'read' },
  'workflow:cancel': { scope: 'actions', level: 'write' },
  'workflow:dispatch': { scope: 'actions', level: 'write' },
  'workflow:approve': { scope: 'actions', level: 'write' },
  'workflow:manage': { scope: 'actions', level: 'admin' },

  'issue:open': { scope: 'issues', level: 'write' },
  'issue:comment': { scope: 'issues', level: 'write' },
  'issue:react': { scope: 'issues', level: 'write' },
  // Under `issues` rather than `contents`: an attachment is part of writing an
  // issue, and a token that may not write code should still be able to file a
  // bug with a screenshot in it.
  'attachment:upload': { scope: 'issues', level: 'write' },
  'issue:label': { scope: 'issues', level: 'write' },
  'issue:assign': { scope: 'issues', level: 'write' },
  'issue:milestone': { scope: 'issues', level: 'write' },
  'issue:close': { scope: 'issues', level: 'write' },
  'issue:lock': { scope: 'issues', level: 'write' },
  'issue:edit-any': { scope: 'issues', level: 'write' },
  'label:manage': { scope: 'issues', level: 'write' },
  'milestone:manage': { scope: 'issues', level: 'write' },

  'pull:open': { scope: 'pull_requests', level: 'write' },
  'pull:review': { scope: 'pull_requests', level: 'write' },
  'pull:close': { scope: 'pull_requests', level: 'write' },
  'pull:request-review': { scope: 'pull_requests', level: 'write' },
  'pull:edit-any': { scope: 'pull_requests', level: 'write' },
  'pull:dismiss-review': { scope: 'pull_requests', level: 'write' },

  'webhook:manage': { scope: 'webhooks', level: 'write' },

  'repository:settings': { scope: 'administration', level: 'write' },
  'branch:protect': { scope: 'administration', level: 'write' },
  'collaborator:manage': { scope: 'administration', level: 'admin' },
  'repository:delete': { scope: 'administration', level: 'admin' },
  'repository:transfer': { scope: 'administration', level: 'admin' },
} as const satisfies Record<RepositoryAbility, TokenRequirement<RepositoryScope>>

/** What each organization ability needs from a token. */
export const ORGANIZATION_ABILITY_SCOPES = {
  'members:view': { scope: 'members', level: 'read' },
  'teams:view': { scope: 'members', level: 'read' },
  'members:manage': { scope: 'members', level: 'write' },
  'teams:manage': { scope: 'members', level: 'write' },

  'repositories:create': { scope: 'organization_administration', level: 'write' },
  'settings:manage': { scope: 'organization_administration', level: 'admin' },
  'organization:delete': { scope: 'organization_administration', level: 'admin' },

  'billing:manage': { scope: 'billing', level: 'admin' },
} as const satisfies Record<OrganizationAbility, TokenRequirement<OrganizationScope>>

/**
 * What each instance-wide ability needs from a token.
 *
 * Read is the fleet as a reader sees it: which pools exist, what is idle, what
 * is draining. Write is the day the machines misbehave - draining a queue,
 * pausing it, taking a runner out. Admin is the boundary work: creating a pool,
 * appointing its maintainers, deciding which plugins may run on it.
 */
export const INSTANCE_ABILITY_SCOPES = {
  'fleet:view': { scope: 'fleet', level: 'read' },
  'fleet:operate': { scope: 'fleet', level: 'write' },
  'fleet:administer': { scope: 'fleet', level: 'admin' },
  // Read is looking: statistics, the user list, the failed-job queue. Write is
  // running the instance: retrying a job, changing a setting. Admin is about
  // people: promoting, demoting and deprovisioning accounts.
  'instance:view': { scope: 'instance_administration', level: 'read' },
  'instance:configure': { scope: 'instance_administration', level: 'write' },
  'instance:administer': { scope: 'instance_administration', level: 'admin' },
} as const satisfies Record<string, TokenRequirement<InstanceScope>>

export type InstanceAbility = keyof typeof INSTANCE_ABILITY_SCOPES

/** One granted permission, as it is stored: one row, not a bit in a field. */
export interface TokenGrant {
  scope: TokenScope
  level: TokenLevel
}

function levelRank(level: TokenLevel): number {
  return TOKEN_LEVELS.indexOf(level)
}

/** Whether a held level covers a required one. */
export function levelSatisfies(held: TokenLevel | null, required: TokenLevel): boolean {
  if (!held)
    return false

  return levelRank(held) >= levelRank(required)
}

/**
 * The level a set of grants holds on a scope.
 *
 * The most permissive wins if a scope somehow appears twice, matching how
 * repository permissions combine. Access widens as grants are added, never
 * narrows, which is the only rule that stays understandable.
 */
export function levelFor(grants: readonly TokenGrant[], scope: TokenScope): TokenLevel | null {
  let held: TokenLevel | null = null

  for (const grant of grants) {
    if (grant.scope !== scope)
      continue

    if (held === null || levelRank(grant.level) > levelRank(held))
      held = grant.level
  }

  return held
}

/** Whether a token's grants permit a repository ability. */
export function tokenAllows(grants: readonly TokenGrant[], ability: RepositoryAbility): boolean {
  const required = REPOSITORY_ABILITY_SCOPES[ability]

  return levelSatisfies(levelFor(grants, required.scope), required.level)
}

/**
 * Whether a token's grants permit an instance-wide ability.
 *
 * Separate from the repository and organization answers because it is not
 * narrowed by a repository selection: a token scoped to two repositories has no
 * standing over the fleet at all, and one carrying `fleet` has it over the
 * whole instance or not at all. The user's own standing is still checked by the
 * caller - a grant is an upper bound, never a promotion.
 */
export function tokenAllowsOnInstance(grants: readonly TokenGrant[], ability: InstanceAbility): boolean {
  const required = INSTANCE_ABILITY_SCOPES[ability]

  return levelSatisfies(levelFor(grants, required.scope), required.level)
}

/** Whether a token's grants permit an organization ability. */
export function tokenAllowsInOrganization(
  grants: readonly TokenGrant[],
  ability: OrganizationAbility,
): boolean {
  const required = ORGANIZATION_ABILITY_SCOPES[ability]

  return levelSatisfies(levelFor(grants, required.scope), required.level)
}

/**
 * The answer that actually decides a request.
 *
 * A grant is an upper bound on what the user could already do, never a
 * widening. Recomputed per request rather than baked in at issue time, so
 * removing somebody from a repository revokes their token's reach into it
 * without anybody having to remember to revoke the token.
 */
export function effectiveCan(input: {
  grants: readonly TokenGrant[]
  userCan: boolean
}, ability: RepositoryAbility): boolean {
  return input.userCan && tokenAllows(input.grants, ability)
}

/** Which repositories a token can see at all. */
export type ResourceSelection = 'all' | 'organization' | 'selected'

export interface TokenReach {
  selection: ResourceSelection
  /** Set when the selection is `organization`. */
  organizationId?: number | null
  /** Set when the selection is `selected`. */
  repositoryIds?: readonly number[]
}

/**
 * Whether a token reaches a repository at all, before any ability is asked.
 *
 * Checked first and separately, because "this token cannot see that repository"
 * and "this token lacks that permission" are different answers, and conflating
 * them is how a debugging session becomes an afternoon.
 */
export function tokenReaches(
  reach: TokenReach,
  repository: { id: number, owner_type: 'user' | 'organization', owner_id: number },
): boolean {
  switch (reach.selection) {
    case 'all':
      return true
    case 'organization':
      return repository.owner_type === 'organization'
        && Number(reach.organizationId ?? 0) === repository.owner_id
    case 'selected':
      return (reach.repositoryIds ?? []).includes(repository.id)
    default:
      return false
  }
}

/**
 * Whether a token reaches an organization itself, before any ability is asked.
 *
 * `tokenAllowsInOrganization` answers what the grants permit and says nothing
 * about *where*: on its own, a token issued for one organization with
 * `members: write` would manage the members of every organization its owner
 * administers. The reach is the other half, and it is narrower than the
 * repository answer on purpose:
 *
 * - `all` reaches every organization its owner belongs to, which is what it
 *   says.
 * - `organization` reaches the one it names.
 * - `selected` reaches no organization at all. It was issued for a list of
 *   repositories, and "may push to these two" is not "may administer whoever
 *   owns them" - reading it that way is the widening this file exists to stop.
 */
export function tokenReachesOrganization(reach: TokenReach, organizationId: number): boolean {
  switch (reach.selection) {
    case 'all':
      return true
    case 'organization':
      return Number(reach.organizationId ?? 0) === Number(organizationId) && Number(organizationId) > 0
    default:
      return false
  }
}

export type TokenState = 'active' | 'expired' | 'revoked'

/**
 * Whether a token is usable, and if not, why.
 *
 * Revoked is checked before expired: a token that was revoked and has since
 * passed its expiry should still report as revoked, because that is the fact
 * somebody reading an audit log needs.
 */
export function tokenState(
  token: { expiresAtMs: number | null, revokedAtMs: number | null },
  nowMs: number,
): TokenState {
  if (token.revokedAtMs !== null && token.revokedAtMs <= nowMs)
    return 'revoked'

  if (token.expiresAtMs !== null && token.expiresAtMs <= nowMs)
    return 'expired'

  return 'active'
}

/** Ninety days, in milliseconds. The default life of a token. */
export const DEFAULT_TOKEN_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000

/** One year. An instance may lower this; nothing may raise it. */
export const MAXIMUM_TOKEN_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000

/**
 * Validate a requested expiry.
 *
 * There is no unlimited option, deliberately. The cost of that decision is that
 * tokens expire in CI at inconvenient moments, which is why the roadmap pairs
 * this with warning somebody before it happens: an expiry people are ambushed
 * by is an expiry they will find a way to avoid setting.
 */
export type ExpiryOutcome =
  | { ok: true, expiresAtMs: number }
  | { ok: false, error: string }

export function resolveExpiry(
  requestedMs: number | null,
  nowMs: number,
  maximumMs: number = MAXIMUM_TOKEN_LIFETIME_MS,
): ExpiryOutcome {
  const expiresAtMs = requestedMs ?? nowMs + DEFAULT_TOKEN_LIFETIME_MS

  if (expiresAtMs <= nowMs)
    return { ok: false, error: 'A token has to expire in the future' }

  if (expiresAtMs > nowMs + maximumMs)
    return { ok: false, error: 'A token cannot last longer than this instance allows' }

  return { ok: true, expiresAtMs }
}

/**
 * Reduce a requested set of grants to the ones this instance recognises.
 *
 * Unknown scopes are dropped rather than refused, so a client built against a
 * newer version asking for a scope this instance has never heard of still gets
 * a working token with less in it, and can tell what it got from the response.
 */
export function normalizeGrants(
  requested: readonly { scope: string, level: string }[],
): TokenGrant[] {
  const known = new Set<string>([...REPOSITORY_SCOPES, ...ORGANIZATION_SCOPES, ...INSTANCE_SCOPES])
  const byScope = new Map<TokenScope, TokenLevel>()

  for (const grant of requested) {
    if (!known.has(grant.scope))
      continue

    if (!(TOKEN_LEVELS as readonly string[]).includes(grant.level))
      continue

    const scope = grant.scope as TokenScope
    const level = grant.level as TokenLevel
    const held = byScope.get(scope)

    if (held === undefined || levelRank(level) > levelRank(held))
      byScope.set(scope, level)
  }

  return [...byScope.entries()]
    .map(([scope, level]) => ({ scope, level }))
    .sort((a, b) => a.scope.localeCompare(b.scope))
}
