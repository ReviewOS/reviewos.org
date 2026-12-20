/**
 * Landing a whole stack does what landing each pull request alone would.
 *
 * The stack merge moved the branch and marked each row merged, and stopped
 * there: each member's issue row stayed open, so its number still read as an
 * open pull request; the issues a description said it fixed stayed open; and
 * `pr:merged` was never emitted, so notifications, webhooks and every listener
 * on it heard nothing about anything merged as part of a stack.
 *
 * Needs a database and git; skips itself without either.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { removeRepositoryDirectory, removeRepositoryOwnerDirectory } from '../helpers/repositoryDirectory'

const created = {
  ownerId: 0,
  reviewerId: 0,
  ownerToken: '',
  reviewerToken: '',
  handle: '',
  name: '',
  diskPath: '',
  temp: '',
  repositoryId: 0,
  parentId: 0,
  childId: 0,
  childHead: '',
}

let available = false
let port = 0
let server: any = null

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

async function git(cwd: string, ...args: string[]): Promise<string> {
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
    },
  })

  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])

  if (code !== 0)
    throw new Error(`git ${args.join(' ')} exited ${code}: ${stderr.trim()}`)

  return stdout.trim()
}

async function post(path: string, token: string, form: Record<string, string>): Promise<{ status: number, body: any }> {
  const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Authorization': `Bearer ${token}`,
    },
    body: new URLSearchParams({ owner: created.handle, repo: created.name, ...form }),
  })

  return { status: answer.status, body: await answer.json().catch(() => null) }
}

async function row(id: number): Promise<any> {
  return await (globalThis as any).db
    .selectFrom('pull_requests')
    .select(['state', 'base_branch', 'stack_parent_id', 'head_sha', 'merged_by_id'])
    .where('id', '=', id)
    .executeTakeFirst()
}

beforeAll(async () => {
  created.temp = mkdtempSync(join(tmpdir(), 'reviewos-stack-merge-'))

  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    const { route } = await import('@stacksjs/router')

    await injectGlobalAutoImports()
    await (globalThis as any).db.selectFrom('users').select(['id']).limit(1).execute()

    await route.importRoutes()
    server = await route.serve({ port: 0, hostname: '127.0.0.1' })
    port = Number((server as any)?.port ?? (server as any)?.server?.port ?? 0)

    if (!port)
      throw new Error('the router did not report a port')

    const { repositoryPath } = await import('../../app/Actions/Git/storage')
    const { initBare } = await import('../../app/Actions/Git/git')
    const { createToken } = await import('@stacksjs/auth')

    const make = async (prefix: string): Promise<{ id: number, handle: string, token: string }> => {
      const handle = unique(prefix)
      const userRow: any = await (globalThis as any).db
        .insertInto('users')
        .values({ name: 'Stack Merger', email: `${handle}@example.com`, handle, password: 'x' })
        .returning(['id'])
        .executeTakeFirst()

      const id = Number(userRow?.id)
      const issued: any = await createToken(id, 'stack merge test')

      return { id, handle, token: String(issued?.plainTextToken ?? issued?.token ?? issued) }
    }

    const owner = await make('smo')
    const reviewer = await make('smr')

    created.ownerId = owner.id
    created.handle = owner.handle
    created.ownerToken = owner.token
    created.reviewerId = reviewer.id
    created.reviewerToken = reviewer.token

    created.name = unique('repo')
    const resolvedPath = repositoryPath(created.handle, created.name)
    created.diskPath = resolvedPath.path!

    const repository: any = await (globalThis as any).db
      .insertInto('repositories')
      .values({
        owner_type: 'user',
        owner_id: created.ownerId,
        name: created.name,
        description: 'created by the stack merge end to end test',
        visibility: 'public',
        default_branch: 'main',
        disk_path: resolvedPath.relative!,
      })
      .returning(['id'])
      .executeTakeFirst()

    created.repositoryId = Number(repository?.id)

    // Write access, so the approvals below are ones the branch rule counts.
    await (globalThis as any).db.insertInto('repo_collaborators').values({
      repository_id: created.repositoryId,
      user_id: created.reviewerId,
      permission: 'write',
    }).execute()


    mkdirSync(resolve(created.diskPath, '..'), { recursive: true })
    await initBare(created.diskPath, 'main')

    const work = join(created.temp, 'seed')
    mkdirSync(work)
    await git(work, 'init', '--initial-branch=main')
    writeFileSync(join(work, 'a.txt'), 'a\n')
    await git(work, 'add', '.')
    await git(work, 'commit', '-m', 'first')
    const baseSha = await git(work, 'rev-parse', 'HEAD')
    await git(work, 'push', created.diskPath, 'main')

    await git(work, 'checkout', '-b', 'change1')
    writeFileSync(join(work, 'b.txt'), 'b\n')
    await git(work, 'add', '.')
    await git(work, 'commit', '-m', 'layer one')
    const parentHead = await git(work, 'rev-parse', 'HEAD')
    await git(work, 'push', created.diskPath, 'change1')

    await git(work, 'checkout', '-b', 'change2')
    writeFileSync(join(work, 'c.txt'), 'c\n')
    await git(work, 'add', '.')
    await git(work, 'commit', '-m', 'layer two')
    created.childHead = await git(work, 'rev-parse', 'HEAD')
    await git(work, 'push', created.diskPath, 'change2')

    const parent: any = await (globalThis as any).db
      .insertInto('pull_requests')
      .values({
        repository_id: created.repositoryId,
        number: 1,
        title: 'Layer one',
        body: 'Fixes #3',
        author_id: created.ownerId,
        state: 'open',
        head_branch: 'change1',
        head_sha: parentHead,
        base_branch: 'main',
        base_sha: baseSha,
        draft: false,
        mergeable_state: 'clean',
        additions: 1,
        deletions: 0,
        changed_files: 1,
      })
      .returning(['id'])
      .executeTakeFirst()

    created.parentId = Number(parent?.id)

    const child: any = await (globalThis as any).db
      .insertInto('pull_requests')
      .values({
        repository_id: created.repositoryId,
        number: 2,
        title: 'Layer two',
        body: '',
        author_id: created.ownerId,
        state: 'open',
        head_branch: 'change2',
        head_sha: created.childHead,
        base_branch: 'change1',
        base_sha: parentHead,
        draft: false,
        mergeable_state: 'clean',
        additions: 1,
        deletions: 0,
        changed_files: 1,
        stack_parent_id: created.parentId,
      })
      .returning(['id'])
      .executeTakeFirst()

    created.childId = Number(child?.id)

    // The issue the bottom layer says it fixes.
    await (globalThis as any).db.insertInto('issues').values({
      repository_id: created.repositoryId,
      number: 3,
      title: 'Something to fix',
      author_id: created.ownerId,
      state: 'open',
      is_pull_request: false,
    }).execute()

    available = true
  }
  catch (error) {
    console.warn(`[e2e] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 120_000)

afterAll(async () => {
  const db = (globalThis as any).db
  try {
    if (created.repositoryId) {
      await db.deleteFrom('repo_collaborators').where('repository_id', '=', created.repositoryId).execute()
      await db.deleteFrom('issues').where('repository_id', '=', created.repositoryId).execute()
      await db.updateTable('pull_requests').set({ stack_parent_id: null }).where('repository_id', '=', created.repositoryId).execute()
      await db.deleteFrom('pull_requests').where('repository_id', '=', created.repositoryId).execute()
      await db.deleteFrom('activity_events').where('repository_id', '=', created.repositoryId).execute()
      await db.deleteFrom('repository_contributors').where('repository_id', '=', created.repositoryId).execute()
      await db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute()
    }
    for (const id of [created.ownerId, created.reviewerId]) {
      if (!id)
        continue
      await db.deleteFrom('notification_subscriptions').where('user_id', '=', id).execute()
      await db.deleteFrom('notifications').where('user_id', '=', id).execute()
      await db.deleteFrom('activity_events').where('actor_id', '=', id).execute()
      await db.deleteFrom('users').where('id', '=', id).execute()
    }
  }
  catch (error) { console.warn('[stack-merge] cleanup:', error instanceof Error ? error.message : error) }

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
  catch { /* already down */ }
})

describe('merging a whole stack', () => {
  test('closes what each member said it fixes, settles their issue rows, and says so', async () => {
    if (!available)
      return

    const { listen } = await import('@stacksjs/events')
    const merged: number[] = []
    listen('pr:merged', (payload: any) => {
      if ([created.parentId, created.childId].includes(Number(payload?.subjectId)))
        merged.push(Number(payload.subjectId))
    })

    const answer = await post('/api/repos/pulls/merge-stack', created.ownerToken, { number: '2', strategy: 'merge' })
    expect(answer.status, JSON.stringify(answer.body)).toBe(200)

    expect(String((await row(created.parentId))?.state)).toBe('merged')
    expect(String((await row(created.childId))?.state)).toBe('merged')

    const issues: any[] = await (globalThis as any).db
      .selectFrom('issues')
      .select(['number', 'state'])
      .where('repository_id', '=', created.repositoryId)
      .execute()
    const state = (number: number) => String(issues.find(issue => Number(issue.number) === number)?.state)

    expect(state(3)).toBe('closed')
    expect(state(1)).not.toBe('open')
    expect(state(2)).not.toBe('open')
    expect(merged.sort()).toEqual([created.parentId, created.childId].sort())
  }, 60_000)
})
