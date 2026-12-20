// Who replaces whom in a concurrency group, when events arrive out of order or
// wait for a person.
//
// Two rules that were missing. Under `cancel-in-progress` a run cancelled every
// other live run in its group by id alone, so the slower listener for an older
// push wrote its run last and cancelled the run for the newer one. And a fork's
// run waiting for approval joined its group the moment it was written: a run
// nobody may ever approve cancelled the group's running run, and once approved
// it went straight to `queued` and ran beside the run it should have waited for.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { rescue } from '@stacksjs/error-handling'
import { removeRepositoryDirectory, removeRepositoryOwnerDirectory } from '../helpers/repositoryDirectory'

const created = { ownerId: 0, strangerId: 0, repositoryId: 0, handle: '', name: '', diskPath: '', temp: '', older: '', newer: '' }

let available = false
let db: any = null
let dispatch: typeof import('../../app/Actions/Workflow/dispatch')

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

async function runOf(id: number): Promise<any> {
  return db
    .selectFrom('workflow_runs')
    .select(['id', 'state', 'approval_state', 'concurrency_group', 'conclusion_reason'])
    .where('id', '=', id)
    .executeTakeFirst()
}

async function runsIn(group: string, ids: readonly number[]): Promise<any[]> {
  const rows = await Promise.all(ids.map(runOf))

  return rows.filter(row => row && String(row.concurrency_group) === group)
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    await injectGlobalAutoImports()
    db = (globalThis as any).db
    await db.selectFrom('users').select(['id']).limit(1).execute()

    dispatch = await import('../../app/Actions/Workflow/dispatch')
    const { syncWorkflowFile } = await import('../../app/Actions/Workflow/sync')
    const { repositoryPath } = await import('../../app/Actions/Git/storage')
    const { initBare } = await import('../../app/Actions/Git/git')

    created.temp = mkdtempSync(join(tmpdir(), 'concurrency-order-'))
    created.handle = unique('cco')

    const owner: any = await db.insertInto('users')
      .values({ name: 'Order', email: `${created.handle}@example.com`, handle: created.handle, password: 'x' })
      .returning(['id']).executeTakeFirst()
    created.ownerId = Number(owner?.id)

    const strangerHandle = unique('ccs')
    const stranger: any = await db.insertInto('users')
      .values({ name: 'Stranger', email: `${strangerHandle}@example.com`, handle: strangerHandle, password: 'x' })
      .returning(['id']).executeTakeFirst()
    created.strangerId = Number(stranger?.id)

    created.name = unique('repo')
    const located = repositoryPath(created.handle, created.name)
    created.diskPath = located.path!

    const repository: any = await db.insertInto('repositories').values({
      owner_type: 'user',
      owner_id: created.ownerId,
      name: created.name,
      visibility: 'public',
      default_branch: 'main',
      disk_path: located.relative!,
    }).returning(['id']).executeTakeFirst()
    created.repositoryId = Number(repository?.id)

    mkdirSync(resolve(created.diskPath, '..'), { recursive: true })
    await initBare(created.diskPath, 'main')

    const work = join(created.temp, 'seed')
    mkdirSync(work)
    await git(work, 'init', '--initial-branch=main')
    writeFileSync(join(work, 'a.txt'), 'a\n')
    await git(work, 'add', '.')
    await git(work, 'commit', '-m', 'older')
    created.older = await git(work, 'rev-parse', 'HEAD')
    writeFileSync(join(work, 'b.txt'), 'b\n')
    await git(work, 'add', '.')
    await git(work, 'commit', '-m', 'newer')
    created.newer = await git(work, 'rev-parse', 'HEAD')
    await git(work, 'push', created.diskPath, 'main')

    for (const [path, group, cancel] of [['cancel.yml', 'cancelling', true], ['serial.yml', 'serial', false]] as const) {
      await syncWorkflowFile({
        repositoryId: created.repositoryId,
        ownerType: 'user',
        ownerId: created.ownerId,
        path: `.github/workflows/${path}`,
        source: `name: ${group}
on: [push, pull_request]
concurrency:
  group: ${group}
  cancel-in-progress: ${cancel}
jobs:
  ship:
    runs-on: ubuntu-latest
    steps:
      - run: ./ship
`,
        sha: created.older,
      })
    }

    available = true
  }
  catch (error) {
    console.warn(`[concurrency-order] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 120_000)

afterAll(async () => {
  if (db && created.repositoryId)
    await rescue(() => db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute(), undefined)
  for (const id of [created.ownerId, created.strangerId]) {
    if (db && id)
      await rescue(() => db.deleteFrom('users').where('id', '=', id).execute(), undefined)
  }

  if (created.diskPath) {
    removeRepositoryDirectory(created.diskPath)

    try {
      removeRepositoryOwnerDirectory(created.diskPath)
    }
    catch { /* somebody else's repository lives there too */ }
  }

  if (created.temp)
    rmSync(created.temp, { recursive: true, force: true })
})

let newerPush: number[] = []

describe('cancel-in-progress, with pushes that arrive out of order', () => {
  test('the run for the older commit ends, and the newer run keeps going', async () => {
    if (!available)
      return

    newerPush = (await dispatch.dispatchPush({ repositoryId: created.repositoryId, event: { ref: 'refs/heads/main' }, headSha: created.newer })).created
    const olderPush = (await dispatch.dispatchPush({ repositoryId: created.repositoryId, event: { ref: 'refs/heads/main' }, headSha: created.older })).created

    const [kept] = await runsIn('cancelling', newerPush)
    const [stale] = await runsIn('cancelling', olderPush)

    expect(String(kept.state)).toBe('queued')
    expect(String(stale.state)).toBe('cancelled')
    expect(String(stale.conclusion_reason)).toContain('newer commit')
  }, 60_000)
})

describe('a fork\'s run waiting for approval', () => {
  let forkRuns: number[] = []

  test('cancels nothing in its group while nobody has approved it', async () => {
    if (!available)
      return

    forkRuns = (await dispatch.dispatchPullRequest({
      repositoryId: created.repositoryId,
      headSha: created.newer,
      ref: 'refs/pull/1/head',
      number: 1,
      actorId: created.strangerId,
      event: { activity: 'opened', baseBranch: 'main', headBranch: 'change', fromFork: true, draft: false },
    })).created

    const [held] = await runsIn('cancelling', forkRuns)
    const [running] = await runsIn('cancelling', newerPush)

    expect(String(held.approval_state)).toBe('required')
    expect(String(running.state)).toBe('queued')
  }, 60_000)

  test('and once approved, waits behind the run already in its group', async () => {
    if (!available)
      return

    const [held] = await runsIn('serial', forkRuns)

    // What the approval action writes, then the admission it now asks for.
    await db.updateTable('workflow_runs')
      .set({ approval_state: 'approved', state: 'queued', conclusion_reason: null })
      .where('id', '=', Number(held.id))
      .execute()
    await dispatch.admitApprovedRun(Number(held.id))

    const after = await runOf(Number(held.id))

    expect(String(after.state)).toBe('waiting')
    expect(String(after.conclusion_reason)).toContain('Waiting for run')
  }, 60_000)
})
