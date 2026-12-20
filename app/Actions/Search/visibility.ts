/**
 * Which of these results is this reader allowed to see.
 *
 * **The index is not a permission boundary and is never treated as one.** Every
 * repository goes in, private ones included, because an index that only holds
 * public rows cannot serve the search a signed-in maintainer actually wants -
 * their own work. What keeps that safe is that nothing here believes a document
 * about who may read it.
 *
 * The tempting shortcut is to stamp `visibility` on each document and add
 * `filter_by: visibility:=public` for anonymous readers. That is wrong in a way
 * that does not show up in testing: the index is a copy, and a copy goes stale.
 * A repository flipped from public to private is public in Typesense until a
 * job catches up, and the window between those two facts is exactly when
 * somebody is looking. Worse, the filter is a query parameter - one caller that
 * forgets it, one endpoint that builds its own query, and the whole thing is
 * open, with no error anywhere.
 *
 * So the index is treated as a *candidate generator* and nothing more. It says
 * which repositories might match; the database says which the reader may see,
 * through the same `canOnRepository` that guards the wire protocol and the
 * browse pages. There is one answer to "may this person read this repository"
 * in this codebase, and search asks it rather than approximating it.
 *
 * The cost is a handful of queries per result page, whatever its size. That is
 * the correct thing to spend: the alternative is a leak nobody notices until
 * it is a report.
 */

import type { RepositoryPermission, RepositoryVisibility } from '../../Permissions'
import type { RepositoryGrants } from '../Git/access'
import { db } from '@stacksjs/database'
import { canOnRepository } from '../../Permissions'
import { permissionOn } from '../Git/access'
import { effectiveTeams } from '../Team/resolve'

/** A repository as the permission check needs it, however it was found. */
export interface SearchableRepository {
  id: number
  owner_type: 'user' | 'organization'
  owner_id: number
  visibility: RepositoryVisibility
}

/**
 * The repositories, of these, that this reader may read.
 *
 * Ids in, ids out, in one pass. Takes the whole page rather than one row at a
 * time so the caller cannot accidentally write a loop that checks the first
 * result and renders the rest.
 *
 * An anonymous reader is `null`, not a sentinel user id. `canOnRepository`
 * already refuses everything but reading a public repository for `null`, and
 * inventing a "guest" row here would mean two places deciding what a stranger
 * can do.
 */
export async function readableRepositoryIds(
  candidateIds: readonly number[],
  viewerId: number | null,
): Promise<Set<number>> {
  const allowed = new Set<number>()

  const ids = [...new Set(candidateIds)].filter(id => Number.isInteger(id) && id > 0)
  if (ids.length === 0)
    return allowed

  // Read the rows the index claimed exist. A document whose repository has been
  // deleted simply drops out here, which is right: the index is a copy and this
  // is the authority.
  const rows = await db
    .selectFrom('repositories')
    .select(['id', 'owner_type', 'owner_id', 'visibility'])
    .where('id', 'in', ids)
    .execute()

  const restricted: SearchableRepository[] = []

  for (const row of rows as any[]) {
    const repository: SearchableRepository = {
      id: Number(row.id),
      owner_type: String(row.owner_type) as 'user' | 'organization',
      owner_id: Number(row.owner_id),
      visibility: String(row.visibility) as RepositoryVisibility,
    }

    // Public is public, and the only shortcut taken - see `mayRead`.
    if (repository.visibility === 'public')
      allowed.add(repository.id)
    else if (viewerId !== null)
      restricted.push(repository)
  }

  if (restricted.length === 0 || viewerId === null)
    return allowed

  /*
   * Every grant for the whole page at once, then the same `canOnRepository`
   * per row that `mayRead` asks.
   *
   * This asked `permissionOn` row by row: five queries a repository, for up
   * to the thousand hits one search may scan - so a reader who could see
   * little of a large index turned one search into thousands of queries. The
   * batch below is the same lookups keyed by repository and organization, and
   * the test beside it holds its answer equal to `permissionOn`'s.
   */
  const grants = await grantsForRepositories(restricted, viewerId)

  for (const repository of restricted) {
    const held = grants.get(repository.id)
    if (!held)
      continue

    const may = canOnRepository({
      userId: viewerId,
      visibility: repository.visibility,
      ownerUserId: repository.owner_type === 'user' ? repository.owner_id : null,
      ...held,
    }, 'repository:read')

    if (may)
      allowed.add(repository.id)
  }

  return allowed
}

/**
 * What `permissionOn` answers, for many repositories and one person, in a fixed
 * number of queries.
 *
 * The same sources with the same rules, and each rule is worth naming because
 * the point is that none of them is approximated:
 *
 * - a collaborator row on the repository;
 * - an *accepted* membership of the owning organization, withheld when the
 *   organization requires a second factor the person does not hold - and if
 *   the organization row cannot be read, treated as satisfied, as
 *   `holdsRequiredFactor` does;
 * - team grants only for somebody who stands in that organization, through
 *   every team they joined there and each one's ancestors;
 * - the site administrator flag.
 *
 * Lives beside its one caller rather than in `Git/access.ts` so the access
 * module keeps a single definition to audit; the equivalence test is what
 * keeps the two from drifting.
 */
export async function grantsForRepositories(
  repositories: ReadonlyArray<Pick<SearchableRepository, 'id' | 'owner_type' | 'owner_id'>>,
  userId: number,
): Promise<Map<number, RepositoryGrants>> {
  const answer = new Map<number, RepositoryGrants>()
  if (repositories.length === 0)
    return answer

  const ids = [...new Set(repositories.map(repository => Number(repository.id)))]

  const collaborators: any[] = await db
    .selectFrom('repo_collaborators')
    .select(['repository_id', 'permission'])
    .where('user_id', '=', userId)
    .where('repository_id', 'in', ids)
    .execute()

  // The first row per repository, as `executeTakeFirst` would have taken it.
  const collaboratorOn = new Map<number, RepositoryPermission>()
  for (const row of collaborators) {
    if (!collaboratorOn.has(Number(row.repository_id)))
      collaboratorOn.set(Number(row.repository_id), String(row.permission) as RepositoryPermission)
  }

  const user: any = await db
    .selectFrom('users')
    .select(['is_admin', 'two_factor_enabled'])
    .where('id', '=', userId)
    .executeTakeFirst()

  const organizationIds = [...new Set(repositories
    .filter(repository => repository.owner_type === 'organization')
    .map(repository => Number(repository.owner_id)))]

  const roleIn = new Map<number, 'owner' | 'admin' | 'member'>()

  if (organizationIds.length > 0) {
    const memberships: any[] = await db
      .selectFrom('org_members')
      .select(['organization_id', 'role'])
      .where('user_id', '=', userId)
      .where('organization_id', 'in', organizationIds)
      .whereNotNull('joined_at')
      .execute()

    for (const row of memberships) {
      const role = row.role as 'owner' | 'admin' | 'member' | null
      if (role && !roleIn.has(Number(row.organization_id)))
        roleIn.set(Number(row.organization_id), role)
    }
  }

  // The second-factor requirement, for the organizations a role came from.
  if (roleIn.size > 0) {
    try {
      const organizations: any[] = await db
        .selectFrom('organizations')
        .select(['id', 'require_two_factor'])
        .where('id', 'in', [...roleIn.keys()])
        .execute()

      // A passkey satisfies the requirement as well as an authenticator app,
      // as everywhere else the requirement is checked. Asked only when some
      // organization needs the answer.
      const needsFactor = organizations.some(organization => organization.require_two_factor) && !user?.two_factor_enabled
      const hasPasskey = needsFactor
        ? Boolean(await db.selectFrom('passkeys').select(['id']).where('user_id', '=', userId).executeTakeFirst())
        : false

      for (const organization of organizations) {
        if (organization.require_two_factor && !user?.two_factor_enabled && !hasPasskey)
          roleIn.delete(Number(organization.id))
      }
    }
    catch {
      // Satisfied, for the reason `holdsRequiredFactor` gives: a read error
      // must not take an organization's whole access away.
    }
  }

  // Teams, only where the person stands.
  const teamsIn = new Map<number, Set<number>>()

  if (roleIn.size > 0) {
    const seats: any[] = await db
      .selectFrom('team_members')
      .select(['team_id'])
      .where('user_id', '=', userId)
      .execute()

    if (seats.length > 0) {
      const teams: any[] = await db
        .selectFrom('teams')
        .select(['id', 'parent_team_id', 'organization_id'])
        .where('organization_id', 'in', [...roleIn.keys()])
        .execute()

      for (const organizationId of roleIn.keys()) {
        const here = teams.filter(team => Number(team.organization_id) === organizationId)
        const inHere = new Set(here.map(team => Number(team.id)))
        const joined = seats.map(seat => Number(seat.team_id)).filter(teamId => inHere.has(teamId))

        teamsIn.set(organizationId, new Set(effectiveTeams(
          joined,
          here.map(team => ({ id: Number(team.id), parentTeamId: team.parent_team_id === null ? null : Number(team.parent_team_id) })),
        )))
      }
    }
  }

  const allTeams = [...new Set([...teamsIn.values()].flatMap(teams => [...teams]))]
  const teamGrants: any[] = allTeams.length > 0
    ? await db
      .selectFrom('team_repositories')
      .select(['team_id', 'repository_id', 'permission'])
      .where('repository_id', 'in', ids)
      .where('team_id', 'in', allTeams)
      .execute()
    : []

  for (const repository of repositories) {
    const organizationId = repository.owner_type === 'organization' ? Number(repository.owner_id) : null
    const role = organizationId === null ? null : roleIn.get(organizationId) ?? null
    const mine = organizationId === null ? undefined : teamsIn.get(organizationId)

    answer.set(Number(repository.id), {
      collaboratorPermission: collaboratorOn.get(Number(repository.id)) ?? null,
      organizationRole: role,
      teamPermissions: role && mine
        ? teamGrants
          .filter(grant => Number(grant.repository_id) === Number(repository.id) && mine.has(Number(grant.team_id)))
          .map(grant => String(grant.permission) as RepositoryPermission)
        : [],
      isSiteAdmin: Boolean(user?.is_admin),
    })
  }

  return answer
}

/**
 * Whether one reader may read one repository.
 *
 * A thin wrapper over the same check the git transport and the browse pages
 * use, and thin on purpose: the moment search has its own opinion about
 * visibility, the two drift and only one of them is audited.
 */
export async function mayRead(
  repository: SearchableRepository,
  viewerId: number | null,
): Promise<boolean> {
  // Public is public, and answering it without a query keeps the common case
  // off the database. This is the *only* shortcut taken here, and it is safe
  // because it can only ever widen to something already world-readable.
  if (repository.visibility === 'public')
    return true

  if (viewerId === null)
    return false

  const grants = await permissionOn(repository as any, viewerId)

  return canOnRepository({
    userId: viewerId,
    visibility: repository.visibility,
    ownerUserId: repository.owner_type === 'user' ? repository.owner_id : null,
    ...grants,
  }, 'repository:read')
}

/**
 * Drop from a page of hits anything the reader may not see.
 *
 * Order is preserved, because the ranking is the search engine's job and this
 * has no business reordering it - it only removes.
 *
 * **Filtered, not refused.** A page that contained one unreadable row returns
 * the rest rather than an error: the reader is not doing anything wrong, and a
 * 403 would itself confirm that something matching their query exists.
 */
export async function filterToReadable<T>(
  hits: readonly T[],
  repositoryIdOf: (hit: T) => number,
  viewerId: number | null,
): Promise<T[]> {
  if (hits.length === 0)
    return []

  const allowed = await readableRepositoryIds(hits.map(repositoryIdOf), viewerId)

  return hits.filter(hit => allowed.has(repositoryIdOf(hit)))
}

/**
 * Filter hits that belong to a repository rather than being one.
 *
 * An issue, a pull request, a comment: all readable exactly when the repository
 * containing them is. Rather than teach each of those its own rule - which is
 * how three subtly different answers to one question end up in a codebase -
 * they all come through here and the repository decides.
 *
 * The hit carries `repository_id` because the document was built to carry it.
 * That is the whole reason it is in the projection: without it this would need
 * a query per hit to find out which repository to ask about.
 */
export async function filterByRepository<T>(
  hits: readonly T[],
  repositoryIdOf: (hit: T) => number,
  viewerId: number | null,
): Promise<T[]> {
  return await filterToReadable(hits, repositoryIdOf, viewerId)
}
