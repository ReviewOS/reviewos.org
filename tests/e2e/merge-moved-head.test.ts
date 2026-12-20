// A merge lands what the pull request says, or nothing.
//
// The stored head is only as fresh as the last push job. A merge used to land
// it without looking at the branch, so with a newer push still queued the older
// commit was merged, the pull request marked merged, and the branch holding
// the newer commit deleted: work nobody reviewed or merged, gone from view.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const created = { ownerId: 0, token: '', handle: '', name: '', repositoryId: 0, pullRequestId: 0, bare: '', work: '', b: '', c: '' }
let available = false
let port = 0
let server: any = null
const extraPullRequests: number[] = []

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

async function commit(file: string, text: string): Promise<string> {
  await Bun.write(join(created.work, file), text)
  await git(created.work, 'add', file)
  await git(created.work, 'commit', '-q', '-m', `add ${file}`)
  return await git(created.work, 'rev-parse', 'HEAD')
}

async function merge(sha?: string): Promise<{ status: number, body: any }> {
  const answer = await fetch(`http://127.0.0.1:${port}/api/repos/pulls/merge`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${created.token}`, 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ owner: created.handle, repo: created.name, number: 1, strategy: 'merge', ...(sha ? { sha } : {}) }),
  })
  return { status: answer.status, body: await answer.json().catch(() => ({})) }
}

async function pullRequest(): Promise<any> {
  return await (globalThis as any).db.selectFrom('pull_requests').select(['state', 'head_sha']).where('id', '=', created.pullRequestId).executeTakeFirst()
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

    created.handle = unique('mvh')
    const owner: any = await db.insertInto('users').values({ name: 'Merger', email: `${created.handle}@example.com`, handle: created.handle, password: 'x' }).returning(['id']).executeTakeFirst()
    created.ownerId = Number(owner?.id)
    const issued: any = await createToken(created.ownerId, 'moved head test')
    created.token = String(issued?.plainTextToken ?? issued?.token ?? issued)

    created.name = unique('code')
    created.bare = repositoryPath(created.handle, created.name).path!
    await git(process.cwd(), 'init', '--bare', '-q', '--initial-branch=main', created.bare)

    created.work = await mkdtemp(join(tmpdir(), 'merge-moved-head-'))
    await git(created.work, 'init', '-q', '--initial-branch=main')
    const a = await commit('a.txt', 'a\n')
    await git(created.work, 'push', '-q', created.bare, 'main')
    await git(created.work, 'checkout', '-q', '-b', 'change')
    created.b = await commit('b.txt', 'b\n')
    await git(created.work, 'push', '-q', created.bare, 'change')

    const repository: any = await db.insertInto('repositories').values({
      owner_type: 'user', owner_id: created.ownerId, name: created.name, visibility: 'public', default_branch: 'main', disk_path: `${created.handle}/${created.name}.git`,
    }).returning(['id']).executeTakeFirst()
    created.repositoryId = Number(repository?.id)

    const pr: any = await db.insertInto('pull_requests').values({
      repository_id: created.repositoryId, number: 1, title: 'A change', author_id: created.ownerId, state: 'open',
      head_branch: 'change', head_sha: created.b, base_branch: 'main', base_sha: a, draft: false, mergeable_state: 'clean',
    }).returning(['id']).executeTakeFirst()
    created.pullRequestId = Number(pr?.id)

    // A push the job has not caught up with yet: the branch moves, the row does not.
    created.c = await commit('c.txt', 'c\n')
    await git(created.work, 'push', '-q', created.bare, 'change')

    available = Boolean(port && created.pullRequestId && created.token)
  }
  catch (error) {
    console.warn(`[merge-moved-head] skipping: ${error instanceof Error ? error.message : String(error)}`)
  }
}, 120_000)

afterAll(async () => {
  const db = (globalThis as any).db
  // Each on its own, so one that fails cannot leave the rest behind.
  const quietly = async (run: () => Promise<unknown>) => {
    try { await run() }
    catch (error) { console.warn('[merge-moved-head] cleanup:', error instanceof Error ? error.message : error) }
  }

  if (created.repositoryId) {
    await quietly(() => db.deleteFrom('issues').where('repository_id', '=', created.repositoryId).execute())
    await quietly(() => db.deleteFrom('pull_requests').where('repository_id', '=', created.repositoryId).execute())
    // The push job and the merge write these, and each one holds the repository.
    await quietly(() => db.deleteFrom('repository_contributors').where('repository_id', '=', created.repositoryId).execute())
    await quietly(() => db.deleteFrom('activity_events').where('repository_id', '=', created.repositoryId).execute())
    await quietly(() => db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute())
  }
  if (created.ownerId) {
    await quietly(() => db.deleteFrom('access_tokens').where('user_id', '=', created.ownerId).execute())
    await quietly(() => db.deleteFrom('users').where('id', '=', created.ownerId).execute())
  }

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

describe('merging a pull request whose branch has moved', () => {
  test('is refused, and the newer commit stays on its branch', async () => {
    if (!available)
      return

    const answer = await merge()
    expect(answer.status).toBe(409)
    expect(String((await pullRequest()).state)).toBe('open')
    expect(await git(created.bare, 'rev-parse', 'refs/heads/change')).toBe(created.c)
    expect(await git(created.bare, 'rev-parse', 'refs/heads/main')).not.toBe(created.b)
  }, 30_000)

  test('and once the pull request has caught up, a merge naming an older head is refused too', async () => {
    if (!available)
      return

    await (globalThis as any).db.updateTable('pull_requests').set({ head_sha: created.c }).where('id', '=', created.pullRequestId).execute()

    // A push job for the older push, running late or retried: it must not move
    // the pull request back to a commit the branch no longer holds.
    const { parseRefUpdates } = await import('../../app/Actions/Git/push')
    const { default: ProcessPushJob } = await import('../../app/Jobs/ProcessPushJob')
    await ProcessPushJob.handle({ gitDir: created.bare, updates: parseRefUpdates(`${'0'.repeat(40)} ${created.b} refs/heads/change`) })
    expect(String((await pullRequest()).head_sha)).toBe(created.c)

    expect((await merge(created.b)).status).toBe(409)

    const landed = await merge(created.c)
    expect(landed.status).toBeLessThan(300)
    expect(String((await pullRequest()).state)).toBe('merged')
  }, 30_000)
  /*
   * A squash is the author's change, landed by somebody else. It used to name
   * the merger as author, crediting every squashed contribution in blame and
   * history to whoever pressed the button.
   */
  test('a squash names the pull request\'s author as author and the merger as committer', async () => {
    if (!available)
      return

    const db = (globalThis as any).db
    const authorHandle = unique('mvha')
    const author: any = await db.insertInto('users').values({ name: 'Contributor', email: `${authorHandle}@example.com`, handle: authorHandle, password: 'x' }).returning(['id']).executeTakeFirst()

    try {
      await git(created.work, 'checkout', '-q', '-b', 'contribution', 'change')
      const head = await commit('d.txt', 'd\n')
      await git(created.work, 'push', '-q', created.bare, 'contribution')
      const base = await git(created.bare, 'rev-parse', 'refs/heads/main')

      const pr: any = await db.insertInto('pull_requests').values({
        repository_id: created.repositoryId, number: 2, title: 'A contribution', author_id: Number(author.id), state: 'open',
        head_branch: 'contribution', head_sha: head, base_branch: 'main', base_sha: base, draft: false, mergeable_state: 'clean',
      }).returning(['id']).executeTakeFirst()
      extraPullRequests.push(Number(pr.id))

      const answer = await fetch(`http://127.0.0.1:${port}/api/repos/pulls/merge`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${created.token}`, 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ owner: created.handle, repo: created.name, number: 2, strategy: 'squash' }),
      })
      expect(answer.status).toBeLessThan(300)

      const names = await git(created.bare, 'log', '-1', '--format=%an %cn', 'refs/heads/main')
      expect(names).toBe(`${authorHandle} ${created.handle}`)
    }
    finally {
      // The merge wrote the pull request's issue row, which names its author.
      await db.deleteFrom('issues').where('repository_id', '=', created.repositoryId).where('number', '=', 2).execute()
      await db.deleteFrom('activity_events').where('actor_id', '=', Number(author.id)).execute()
      for (const id of extraPullRequests.splice(0))
        await db.deleteFrom('pull_requests').where('id', '=', id).execute()
      await db.deleteFrom('users').where('id', '=', Number(author.id)).execute()
    }
  }, 30_000)
})
