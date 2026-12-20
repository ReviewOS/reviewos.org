// The batched access check, held to the answer of the one it replaced.
//
// Search asked `permissionOn` once per restricted hit, five queries each, for
// up to a thousand hits a search. `grantsForRepositories` asks the same
// questions for a whole page at once. Speed is the reason it exists and the
// least important thing about it: what matters is that it answers exactly as
// `permissionOn` does, so every case below computes both and compares them -
// the grants themselves, not only the final yes or no, so a difference that
// happens to cancel out on today's ladder still fails.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

let available = false
let db: any
let grantsForRepositories: typeof import('../../app/Actions/Search/visibility').grantsForRepositories
let readableRepositoryIds: typeof import('../../app/Actions/Search/visibility').readableRepositoryIds
let permissionOn: typeof import('../../app/Actions/Git/access').permissionOn
let canOnRepository: typeof import('../../app/Permissions').canOnRepository

const made = { users: [] as number[], organizations: [] as number[], repositories: [] as number[], teams: [] as number[] }
const people: Record<string, number> = {}
const repositories: Array<{ id: number, owner_type: 'user' | 'organization', owner_id: number, visibility: 'public' | 'private' | 'internal' }> = []

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

async function user(label: string, extra: Record<string, unknown> = {}): Promise<number> {
  const handle = unique('vb')
  const row: any = await db.insertInto('users')
    .values({ name: label, email: `${handle}@example.com`, handle, password: 'x', ...extra })
    .returning(['id']).executeTakeFirst()
  const id = Number(row?.id)
  made.users.push(id)
  people[label] = id
  return id
}

async function organization(requireTwoFactor: boolean): Promise<number> {
  const handle = unique('vborg')
  const row: any = await db.insertInto('organizations')
    .values({ handle, name: handle, require_two_factor: requireTwoFactor })
    .returning(['id']).executeTakeFirst()
  const id = Number(row?.id)
  made.organizations.push(id)
  return id
}

async function repository(ownerType: 'user' | 'organization', ownerId: number, visibility: 'public' | 'private' | 'internal'): Promise<number> {
  const name = unique('vbrepo')
  const row: any = await db.insertInto('repositories')
    .values({ owner_type: ownerType, owner_id: ownerId, name, visibility, default_branch: 'main', disk_path: `vb/${name}.git` })
    .returning(['id']).executeTakeFirst()
  const id = Number(row?.id)
  made.repositories.push(id)
  repositories.push({ id, owner_type: ownerType, owner_id: ownerId, visibility })
  return id
}

async function team(organizationId: number, parent: number | null): Promise<number> {
  const slug = unique('vbteam')
  const row: any = await db.insertInto('teams')
    .values({ organization_id: organizationId, name: slug, slug, parent_team_id: parent })
    .returning(['id']).executeTakeFirst()
  const id = Number(row?.id)
  made.teams.push(id)
  return id
}

async function member(organizationId: number, userId: number, role: string, accepted = true): Promise<void> {
  await db.insertInto('org_members')
    .values({ organization_id: organizationId, user_id: userId, role, joined_at: accepted ? new Date().toISOString().replace('T', ' ').slice(0, 19) : null })
    .execute()
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    await injectGlobalAutoImports()
    db = (globalThis as any).db
    await db.selectFrom('users').select(['id']).limit(1).execute()
  }
  catch (error) {
    console.warn(`[search-visibility-batch] skipping, no database: ${error instanceof Error ? error.message : String(error)}`)
    return
  }

  ;({ grantsForRepositories, readableRepositoryIds } = await import('../../app/Actions/Search/visibility'))
  ;({ permissionOn } = await import('../../app/Actions/Git/access'))
  ;({ canOnRepository } = await import('../../app/Permissions'))

  const owner = await user('owner')
  const collaborator = await user('collaborator')
  const orgOwner = await user('org owner')
  const orgMember = await user('org member')
  const invited = await user('invited, not accepted')
  const noFactor = await user('member without a second factor')
  const withFactor = await user('member with a second factor', { two_factor_enabled: true })
  const childTeamMember = await user('child team member')
  const otherOrgTeamMember = await user('seat in another organization\'s team')
  const removed = await user('team seat, no membership')
  await user('site admin', { is_admin: true })
  await user('stranger')

  const open = await organization(false)
  const strict = await organization(true)
  const elsewhere = await organization(false)

  const personalPrivate = await repository('user', owner, 'private')
  await repository('user', owner, 'internal')
  await repository('user', owner, 'public')
  const orgPrivate = await repository('organization', open, 'private')
  const orgSecond = await repository('organization', open, 'private')
  const strictPrivate = await repository('organization', strict, 'private')
  await repository('organization', elsewhere, 'private')

  await db.insertInto('repo_collaborators').values({ repository_id: personalPrivate, user_id: collaborator, permission: 'write' }).execute()
  await db.insertInto('repo_collaborators').values({ repository_id: orgSecond, user_id: collaborator, permission: 'triage' }).execute()

  await member(open, orgOwner, 'owner')
  await member(open, orgMember, 'member')
  await member(open, invited, 'admin', false)
  await member(open, childTeamMember, 'member')
  await member(strict, noFactor, 'admin')
  await member(strict, withFactor, 'member')
  await member(elsewhere, otherOrgTeamMember, 'member')

  // A parent team granted one repository, a child under it, and a seat in
  // the child: inheritance runs downward, so the child's member gets it.
  const parent = await team(open, null)
  const child = await team(open, parent)
  await db.insertInto('team_repositories').values({ team_id: parent, repository_id: orgPrivate, permission: 'maintain' }).execute()
  await db.insertInto('team_members').values({ team_id: child, user_id: childTeamMember }).execute()

  // A seat in another organization's team must grant nothing here, and a
  // seat in this organization's team without a membership must grant nothing.
  const foreign = await team(elsewhere, null)
  await db.insertInto('team_repositories').values({ team_id: foreign, repository_id: orgPrivate, permission: 'admin' }).execute()
  await db.insertInto('team_members').values({ team_id: foreign, user_id: otherOrgTeamMember }).execute()
  await db.insertInto('team_members').values({ team_id: parent, user_id: removed }).execute()

  // The strict organization's team, for a member it withholds a role from.
  const strictTeam = await team(strict, null)
  await db.insertInto('team_repositories').values({ team_id: strictTeam, repository_id: strictPrivate, permission: 'write' }).execute()
  await db.insertInto('team_members').values({ team_id: strictTeam, user_id: noFactor }).execute()
  await db.insertInto('team_members').values({ team_id: strictTeam, user_id: withFactor }).execute()

  available = true
}, 120_000)

afterAll(async () => {
  if (!db)
    return

  try {
    if (made.teams.length > 0) {
      await db.deleteFrom('team_members').where('team_id', 'in', made.teams).execute()
      await db.deleteFrom('team_repositories').where('team_id', 'in', made.teams).execute()
      await db.deleteFrom('teams').where('id', 'in', made.teams).execute()
    }
    if (made.repositories.length > 0) {
      await db.deleteFrom('repo_collaborators').where('repository_id', 'in', made.repositories).execute()
      await db.deleteFrom('repositories').where('id', 'in', made.repositories).execute()
    }
    if (made.organizations.length > 0) {
      await db.deleteFrom('org_members').where('organization_id', 'in', made.organizations).execute()
      await db.deleteFrom('organizations').where('id', 'in', made.organizations).execute()
    }
    if (made.users.length > 0)
      await db.deleteFrom('users').where('id', 'in', made.users).execute()
  }
  catch { /* the next run uses fresh names */ }
}, 60_000)

/** Grants in a form two computations can be compared in. */
function normalized(grants: any): any {
  return { ...grants, teamPermissions: [...(grants?.teamPermissions ?? [])].sort() }
}

describe('the batched grants', () => {
  test('equal permissionOn for every person and every repository', async () => {
    if (!available)
      return

    for (const [label, userId] of Object.entries(people)) {
      const batched = await grantsForRepositories(repositories, userId)

      for (const repository of repositories) {
        const single = await permissionOn(repository as any, userId)

        expect({ who: label, repository: repository.id, grants: normalized(batched.get(repository.id)) })
          .toEqual({ who: label, repository: repository.id, grants: normalized(single) })
      }
    }
  }, 120_000)

  test('and so does the readable set, against the one-at-a-time check', async () => {
    if (!available)
      return

    const ids = repositories.map(repository => repository.id)

    for (const [label, userId] of [...Object.entries(people), ['anonymous', null] as [string, null]]) {
      const readable = await readableRepositoryIds(ids, userId)

      for (const repository of repositories) {
        const grants = await permissionOn(repository as any, userId)
        const expected = canOnRepository({
          userId,
          visibility: repository.visibility,
          ownerUserId: repository.owner_type === 'user' ? repository.owner_id : null,
          ...grants,
        }, 'repository:read')

        expect({ who: label, repository: repository.id, readable: readable.has(repository.id) })
          .toEqual({ who: label, repository: repository.id, readable: expected })
      }
    }
  }, 120_000)

  test('cover the cases that make it worth checking', async () => {
    if (!available)
      return

    // Not vacuous: the fixture produces each kind of grant at least once.
    const all = await Promise.all(Object.values(people).map(userId => grantsForRepositories(repositories, userId)))
    const flat = all.flatMap(map => [...map.values()])

    expect(flat.some(grant => grant.collaboratorPermission !== null)).toBe(true)
    expect(flat.some(grant => grant.organizationRole !== null)).toBe(true)
    expect(flat.some(grant => grant.teamPermissions.length > 0)).toBe(true)
    expect(flat.some(grant => grant.isSiteAdmin)).toBe(true)
  }, 120_000)
})
