// Retargeting a pull request starts its review over.
//
// A new base is a new diff. Approvals of the old one kept counting, an armed
// auto-merge then fired into the new base, and the cached mergeability
// described a base the pull request no longer pointed at.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const created = { ownerId: 0, reviewerId: 0, token: '', handle: '', name: '', repositoryId: 0, pullRequestId: 0, bare: '', work: '' }
let available = false
let port = 0
let server: any = null

const unique = (prefix: string) => `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_NOSYSTEM: '1', HOME: cwd },
  })
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  if (code !== 0)
    throw new Error(`git ${args.join(' ')}: ${stderr.trim()}`)
  return stdout.trim()
}

async function commit(file: string): Promise<string> {
  await Bun.write(join(created.work, file), `${file}\n`)
  await git(created.work, 'add', file)
  await git(created.work, 'commit', '-q', '-m', `add ${file}`)
  return await git(created.work, 'rev-parse', 'HEAD')
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    const { route } = await import('@stacksjs/router')
    await injectGlobalAutoImports()
    const db = (globalThis as any).db
    await db.selectFrom('users').select(['id']).limit(1).execute()
    await route.importRoutes()
    server = await route.serve({ port: 0, hostname: '127.0.0.1' })
    port = Number((server as any)?.port ?? 0)

    const { repositoryPath } = await import('../../app/Actions/Git/storage')
    const { createToken } = await import('@stacksjs/auth')

    created.handle = unique('rtg')
    const owner: any = await db.insertInto('users').values({ name: 'Author', email: `${created.handle}@example.com`, handle: created.handle, password: 'x' }).returning(['id']).executeTakeFirst()
    created.ownerId = Number(owner?.id)
    const reviewerHandle = unique('rtgr')
    const reviewer: any = await db.insertInto('users').values({ name: 'Reviewer', email: `${reviewerHandle}@example.com`, handle: reviewerHandle, password: 'x' }).returning(['id']).executeTakeFirst()
    created.reviewerId = Number(reviewer?.id)
    const issued: any = await createToken(created.ownerId, 'retarget test')
    created.token = String(issued?.plainTextToken ?? issued?.token ?? issued)

    created.name = unique('code')
    created.bare = repositoryPath(created.handle, created.name).path!
    await git(process.cwd(), 'init', '--bare', '-q', '--initial-branch=main', created.bare)

    created.work = await mkdtemp(join(tmpdir(), 'pull-request-retarget-'))
    await git(created.work, 'init', '-q', '--initial-branch=main')
    const base = await commit('a.txt')
    await git(created.work, 'push', '-q', created.bare, 'main')
    await git(created.work, 'checkout', '-q', '-b', 'develop')
    const develop = await commit('develop.txt')
    await git(created.work, 'push', '-q', created.bare, 'develop')
    await git(created.work, 'checkout', '-q', '-b', 'change')
    const head = await commit('b.txt')
    await git(created.work, 'push', '-q', created.bare, 'change')

    const repository: any = await db.insertInto('repositories').values({
      owner_type: 'user', owner_id: created.ownerId, name: created.name, visibility: 'public', default_branch: 'main', disk_path: `${created.handle}/${created.name}.git`,
    }).returning(['id']).executeTakeFirst()
    created.repositoryId = Number(repository?.id)

    const pr: any = await db.insertInto('pull_requests').values({
      repository_id: created.repositoryId, number: 1, title: 'A change on develop', author_id: created.ownerId, state: 'open',
      head_branch: 'change', head_sha: head, base_branch: 'develop', base_sha: develop, draft: false, mergeable_state: 'clean',
      auto_merge_strategy: 'merge', auto_merge_by_id: created.ownerId,
    }).returning(['id']).executeTakeFirst()
    created.pullRequestId = Number(pr?.id)
    void base

    await db.insertInto('pull_request_reviews').values({ pull_request_id: created.pullRequestId, reviewer_id: created.reviewerId, state: 'approved', commit_sha: head, body: 'Fine.' }).execute()
    await db.insertInto('pull_request_reviewers').values({ pull_request_id: created.pullRequestId, reviewer_type: 'user', reviewer_id: created.reviewerId, from_code_owners: false, responded_at: new Date().toISOString() }).execute()

    available = Boolean(port && created.pullRequestId && created.token)
  }
  catch (error) {
    console.warn(`[pull-request-retarget] skipping: ${error instanceof Error ? error.message : String(error)}`)
  }
}, 120_000)

afterAll(async () => {
  const db = (globalThis as any).db
  try {
    if (created.pullRequestId) {
      await db.deleteFrom('pull_request_reviews').where('pull_request_id', '=', created.pullRequestId).execute()
      await db.deleteFrom('pull_request_reviewers').where('pull_request_id', '=', created.pullRequestId).execute()
      await db.deleteFrom('pull_requests').where('id', '=', created.pullRequestId).execute()
    }
    if (created.repositoryId)
      await db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute()
    for (const id of [created.ownerId, created.reviewerId].filter(Boolean)) {
      await db.deleteFrom('access_tokens').where('user_id', '=', id).execute()
      await db.deleteFrom('users').where('id', '=', id).execute()
    }
  }
  catch { /* nothing else to release */ }

  // Only what this file made, by the names it made them with.
  if (created.bare) {
    await rm(created.bare, { recursive: true, force: true }).catch(() => undefined)
    await rmdir(dirname(created.bare)).catch(() => undefined)
  }
  if (created.work)
    await rm(created.work, { recursive: true, force: true }).catch(() => undefined)

  try { server?.stop?.(true) }
  catch { /* already down */ }
})

describe('retargeting a pull request', () => {
  test('dismisses approvals, disarms auto-merge and forgets mergeability', async () => {
    if (!available)
      return

    const answer = await fetch(`http://127.0.0.1:${port}/api/repos/pulls`, {
      method: 'PUT',
      headers: { 'Authorization': `Bearer ${created.token}`, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ owner: created.handle, repo: created.name, number: 1, base: 'main' }),
    })
    expect(answer.status).toBe(200)

    const db = (globalThis as any).db
    const row: any = await db.selectFrom('pull_requests').select(['base_branch', 'mergeable_state', 'auto_merge_strategy']).where('id', '=', created.pullRequestId).executeTakeFirst()
    expect(String(row.base_branch)).toBe('main')
    expect(String(row.mergeable_state)).toBe('unknown')
    expect(row.auto_merge_strategy).toBeNull()

    const review: any = await db.selectFrom('pull_request_reviews').select(['state']).where('pull_request_id', '=', created.pullRequestId).executeTakeFirst()
    expect(String(review.state)).toBe('dismissed')

    const request: any = await db.selectFrom('pull_request_reviewers').select(['responded_at']).where('pull_request_id', '=', created.pullRequestId).executeTakeFirst()
    expect(request.responded_at).toBeNull()
  }, 30_000)
})
