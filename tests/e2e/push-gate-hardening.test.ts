// The push gate, through a real `git push` and the real hook.
//
// Each test here is a push that used to land without being judged, or one
// that was judged by a question git could not answer. The rules are unit tested
// in `tests/unit/push-gate-hardening.test.ts`; this proves the gate asks them,
// with the pushed objects still in git's quarantine, which is the part a unit
// test cannot see. Fast-forwards to a branch that forbids force pushes were
// refused for exactly that reason, and nothing else in the suite pushed to one.
//
// Pushes go over the filesystem into the bare repository, which runs the same
// hooks as a push over HTTP or SSH. The actor is handed to the hook the way the
// transports hand it over, through `REVIEWOS_ACTOR_ID`.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { removeRepositoryDirectory, removeRepositoryOwnerDirectory } from '../helpers/repositoryDirectory'

const created = {
  userId: 0,
  memberId: 0,
  repositoryId: 0,
  orgRepositoryId: 0,
  organizationId: 0,
  teamId: 0,
  handle: '',
  name: '',
  diskPath: '',
  temp: '',
}

let port = 0
let available = false
let server: any = null
let db: any = null
let work = ''

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

/** git, without blocking the loop that serves the gate the hook posts to. */
async function git(cwd: string, ...args: string[]): Promise<{ ok: boolean, stdout: string, stderr: string }> {
  const child = Bun.spawn(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'E2E',
      GIT_AUTHOR_EMAIL: 'e2e@example.com',
      GIT_COMMITTER_NAME: 'E2E',
      GIT_COMMITTER_EMAIL: 'e2e@example.com',
      GIT_TERMINAL_PROMPT: '0',
      GIT_WAL: 'off',
      REVIEWOS_ACTOR_ID: String(created.userId),
    },
  })

  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])

  return { ok: code === 0, stdout, stderr }
}

async function must(cwd: string, ...args: string[]): Promise<string> {
  const result = await git(cwd, ...args)
  if (!result.ok)
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)

  return result.stdout.trim()
}

async function commit(message: string): Promise<string> {
  writeFileSync(join(work, `${message.replace(/\W+/g, '-')}.txt`), `${message}\n`)
  await must(work, 'add', '.')
  await must(work, 'commit', '-m', message)

  return await must(work, 'rev-parse', 'HEAD')
}

async function onDisk(ref: string): Promise<string> {
  return (await git(created.temp, '--git-dir', created.diskPath, 'rev-parse', '--verify', '--quiet', ref)).stdout.trim()
}

async function rule(values: Record<string, unknown>): Promise<void> {
  await db.insertInto('protected_branches').values({
    repository_id: created.repositoryId,
    required_approvals: 0,
    dismiss_stale_reviews: false,
    require_conversation_resolution: false,
    required_checks: '[]',
    allow_force_push: false,
    allow_deletion: false,
    require_linear_history: false,
    require_human_approval_for_agents: false,
    require_up_to_date: false,
    enforce_admins: true,
    push_restrictions: '',
    ...values,
  }).execute()
}

async function gate(body: Record<string, unknown>): Promise<any> {
  const response = await fetch(`http://127.0.0.1:${port}/internal/git/pre-receive`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Git-Hook-Secret': process.env.GIT_HOOK_SECRET || '' },
    body: JSON.stringify(body),
  })

  return await response.json()
}

beforeAll(async () => {
  created.temp = mkdtempSync(join(tmpdir(), 'reviewos-gate-e2e-'))

  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    const { route } = await import('@stacksjs/router')

    await injectGlobalAutoImports()
    db = (globalThis as any).db
    await db.selectFrom('users').select(['id']).limit(1).execute()

    await route.importRoutes()
    server = await route.serve({ port: 0, hostname: '127.0.0.1' })
    port = Number((server as any)?.port ?? (server as any)?.server?.port ?? 0)
    if (!port)
      throw new Error('the router did not report a port')

    const { repositoryPath } = await import('../../app/Actions/Git/storage')
    const { initBare } = await import('../../app/Actions/Git/git')
    const { installHooks, useSharedHooks } = await import('../../app/Actions/Git/hooks')

    created.handle = unique('gate')
    created.name = unique('repo')

    const user: any = await db.insertInto('users')
      .values({ name: 'Gate owner', email: `${created.handle}@example.com`, handle: created.handle, password: 'x' })
      .returning(['id'])
      .executeTakeFirst()
    created.userId = Number(user?.id)

    const resolved = repositoryPath(created.handle, created.name)
    created.diskPath = resolved.path!

    const repository: any = await db.insertInto('repositories')
      .values({
        owner_type: 'user',
        owner_id: created.userId,
        name: created.name,
        description: 'created by the push gate end to end test',
        visibility: 'public',
        default_branch: 'main',
        disk_path: resolved.relative!,
      })
      .returning(['id'])
      .executeTakeFirst()
    created.repositoryId = Number(repository?.id)

    mkdirSync(resolve(created.diskPath, '..'), { recursive: true })
    await initBare(created.diskPath, 'main')

    // This run's own hooks directory, pointed at this run's port.
    const hooks = join(created.temp, 'git-hooks')
    const previousUrl = process.env.GIT_HOOK_URL
    process.env.GIT_HOOK_URL = `http://127.0.0.1:${port}`
    await installHooks(hooks)
    process.env.GIT_HOOK_URL = previousUrl
    await useSharedHooks(created.diskPath, hooks)

    work = join(created.temp, 'work')
    mkdirSync(work)
    await must(work, 'init', '--initial-branch=main')
    await must(work, 'remote', 'add', 'origin', created.diskPath)
    await commit('seed')
    await must(work, 'push', 'origin', 'main')

    available = true
  }
  catch (error) {
    console.warn(`[e2e] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 120_000)

afterAll(async () => {
  try {
    if (created.repositoryId)
      await db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute()
    if (created.orgRepositoryId)
      await db.deleteFrom('repositories').where('id', '=', created.orgRepositoryId).execute()
    if (created.teamId) {
      await db.deleteFrom('team_members').where('team_id', '=', created.teamId).execute()
      await db.deleteFrom('teams').where('id', '=', created.teamId).execute()
    }
    if (created.organizationId) {
      await db.deleteFrom('org_members').where('organization_id', '=', created.organizationId).execute()
      await db.deleteFrom('organizations').where('id', '=', created.organizationId).execute()
    }
    for (const id of [created.userId, created.memberId]) {
      if (id)
        await db.deleteFrom('users').where('id', '=', id).execute()
    }
  }
  catch { /* the files still go, below */ }

  if (created.diskPath) {
    removeRepositoryDirectory(created.diskPath)
    try {
      removeRepositoryOwnerDirectory(created.diskPath)
    }
    catch { /* somebody else's repository lives there too */ }
  }

  if (created.temp)
    rmSync(created.temp, { recursive: true, force: true })

  try {
    server?.stop?.(true)
  }
  catch { /* already gone */ }
}, 60_000)

describe('the push gate, through a real push', () => {
  test('the seed push landed, so the gate is answering', async () => {
    if (!available)
      return

    expect(await onDisk('refs/heads/main')).toMatch(/^[0-9a-f]{40}$/)
  })

  /**
   * The quarantine. `merge-base` ran without it, could not see the pushed
   * commit, and every ordinary fast-forward read as a force push.
   */
  test('a fast-forward lands on a branch that forbids force pushes, and a force push does not', async () => {
    if (!available)
      return

    await rule({ pattern: 'ff' })
    await must(work, 'checkout', '-b', 'ff')
    const first = await commit('ff one')
    // Creating the branch is not a force push either.
    expect((await git(work, 'push', 'origin', 'ff')).ok).toBe(true)

    const second = await commit('ff two')
    const forward = await git(work, 'push', 'origin', 'ff')
    expect(forward.stderr).not.toContain('force pushed')
    expect(forward.ok).toBe(true)
    expect(await onDisk('refs/heads/ff')).toBe(second)

    await must(work, 'reset', '--hard', first)
    await commit('ff rewritten')
    const forced = await git(work, 'push', '--force', 'origin', 'ff')
    expect(forced.ok).toBe(false)
    expect(forced.stderr).toContain('cannot be force pushed')
    expect(await onDisk('refs/heads/ff')).toBe(second)
  }, 60_000)

  test('a branch that requires approvals takes no direct push, even from its admin', async () => {
    if (!available)
      return

    await must(work, 'checkout', 'main')
    const landed = await onDisk('refs/heads/main')
    await rule({ pattern: 'main', required_approvals: 1 })

    await commit('straight to main')
    const direct = await git(work, 'push', 'origin', 'main')
    expect(direct.ok).toBe(false)
    expect(direct.stderr).toContain('pull request')
    expect(await onDisk('refs/heads/main')).toBe(landed)

    // `feature:main` is the same door.
    await must(work, 'checkout', '-b', 'feature')
    await commit('on a feature')
    expect((await git(work, 'push', 'origin', 'feature:main')).ok).toBe(false)
    expect(await onDisk('refs/heads/main')).toBe(landed)

    // And the branch it should have gone to takes it.
    expect((await git(work, 'push', 'origin', 'feature')).ok).toBe(true)
  }, 60_000)

  test('a branch that requires linear history refuses a merge commit by push', async () => {
    if (!available)
      return

    await rule({ pattern: 'linear', require_linear_history: true })
    await must(work, 'checkout', '-b', 'linear', 'ff')
    expect((await git(work, 'push', 'origin', 'linear')).ok).toBe(true)

    await must(work, 'checkout', '-b', 'side', 'linear')
    await commit('side one')
    await must(work, 'checkout', 'linear')
    await commit('linear one')
    const before = await onDisk('refs/heads/linear')
    await must(work, 'merge', '--no-ff', '-m', 'a merge', 'side')

    const merged = await git(work, 'push', 'origin', 'linear')
    expect(merged.ok).toBe(false)
    expect(merged.stderr).toContain('merge commit')
    expect(await onDisk('refs/heads/linear')).toBe(before)

    // Without the merge it lands.
    await must(work, 'reset', '--hard', 'HEAD~1')
    expect((await git(work, 'push', 'origin', 'linear')).ok).toBe(true)
  }, 60_000)

  /**
   * `+` is legal in a branch name. The gate's old parser could not read the
   * line, dropped it, judged the push as touching nothing, and let it past a
   * restriction that covers the branch.
   */
  test('a ref name the old parser dropped is judged like any other', async () => {
    if (!available)
      return

    await rule({ pattern: 'fix*', push_restrictions: JSON.stringify({ users: ['nobody-on-this-list'], teams: [] }) })
    await must(work, 'checkout', '-b', 'fix+aws', 'main')
    await commit('aws fix')

    const pushed = await git(work, 'push', 'origin', 'fix+aws')
    expect(pushed.ok).toBe(false)
    expect(pushed.stderr).toContain('restricted')
    expect(await onDisk('refs/heads/fix+aws')).toBe('')
  }, 60_000)

  test('the gate refuses a line it cannot read rather than skipping it', async () => {
    if (!available)
      return

    const decision = await gate({ gitDir: created.diskPath, updates: `${'a'.repeat(40)} ${'b'.repeat(40)} refs/heads/has space\n` })

    expect(decision.ok).toBe(false)
  })

  /**
   * A scan that could not read the push. Here the pushed commit does not
   * exist at all, which is what every scan sees when git fails or the process
   * pool is full: no patch, no blobs, no findings - and that read as clean.
   */
  test('a push the scans could not read is refused, not passed as clean', async () => {
    if (!available)
      return

    const decision = await gate({ gitDir: created.diskPath, updates: `${'0'.repeat(40)} ${'c'.repeat(40)} refs/heads/unscannable\n` })

    expect(decision.ok).toBe(false)
    expect(JSON.stringify(decision.refused)).toContain('scan')
  })

  test('a repository the forge cannot bind is refused', async () => {
    if (!available)
      return

    const decision = await gate({ gitDir: join(created.temp, 'nowhere.git'), updates: `${'0'.repeat(40)} ${'c'.repeat(40)} refs/heads/main\n` })

    expect(decision.ok).toBe(false)
  })
})

describe('who the gate thinks is pushing', () => {
  /**
   * An organization that requires a second factor withholds the role from a
   * member without one, and `permissionOn` withholds their teams with it. The
   * gate's actor kept the teams, so a push restriction naming one of them
   * still let that member onto the branch as a direct collaborator.
   */
  test('a member withheld their standing carries no teams into a push restriction', async () => {
    if (!available)
      return

    const memberHandle = unique('gm')
    const member: any = await db.insertInto('users')
      .values({ name: 'Member', email: `${memberHandle}@example.com`, handle: memberHandle, password: 'x', two_factor_enabled: false })
      .returning(['id'])
      .executeTakeFirst()
    created.memberId = Number(member?.id)

    const organization: any = await db.insertInto('organizations')
      .values({ handle: unique('gorg'), name: 'Strict', require_two_factor: true })
      .returning(['id'])
      .executeTakeFirst()
    created.organizationId = Number(organization?.id)

    await db.insertInto('org_members')
      .values({ organization_id: created.organizationId, user_id: created.memberId, role: 'member', joined_at: new Date().toISOString() })
      .execute()

    const slug = unique('release')
    const team: any = await db.insertInto('teams')
      .values({ organization_id: created.organizationId, name: slug, slug })
      .returning(['id'])
      .executeTakeFirst()
    created.teamId = Number(team?.id)

    await db.insertInto('team_members').values({ team_id: created.teamId, user_id: created.memberId }).execute()

    const repository: any = await db.insertInto('repositories')
      .values({
        owner_type: 'organization',
        owner_id: created.organizationId,
        name: unique('orgrepo'),
        description: 'org',
        visibility: 'private',
        default_branch: 'main',
        disk_path: 'unused',
      })
      .returning(['id'])
      .executeTakeFirst()
    created.orgRepositoryId = Number(repository?.id)

    await db.insertInto('repo_collaborators')
      .values({ repository_id: created.orgRepositoryId, user_id: created.memberId, permission: 'write' })
      .execute()

    const { pushActorFor } = await import('../../app/Actions/Git/access')
    const { restrictionPermits } = await import('../../app/Actions/Repo/branchRules')
    const row: any = await db.selectFrom('repositories').selectAll().where('id', '=', created.orgRepositoryId).executeTakeFirst()

    const actor = await pushActorFor({ ...row, id: Number(row.id), owner_id: Number(row.owner_id) }, created.memberId)

    expect(actor?.teams).toEqual([])
    expect(restrictionPermits({ users: [], teams: [slug] }, actor)).toBe(false)

    // With the factor in place, the same seat counts.
    await db.updateTable('users').set({ two_factor_enabled: true }).where('id', '=', created.memberId).execute()
    const standing = await pushActorFor({ ...row, id: Number(row.id), owner_id: Number(row.owner_id) }, created.memberId)
    expect(standing?.teams).toEqual([slug.toLowerCase()])
  }, 60_000)
})
