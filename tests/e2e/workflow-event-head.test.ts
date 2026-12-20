// The commit a run checks out when no push started it.
//
// An issue, a release, a `repository_dispatch` and a `workflow_run` name a
// branch or a tag, not a commit. These runs used to take the commit where the
// workflow file last changed, so a workflow nobody had edited in a month built
// month-old code for every issue opened today, and a release built whatever
// the tree held when somebody last touched `ci.yml`. The repository here has a
// workflow registered at one commit, a branch that has moved on since, and a
// tag on a commit in between, so each of the three answers is distinguishable.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { rescue } from '@stacksjs/error-handling'
import { removeRepositoryDirectory, removeRepositoryOwnerDirectory } from '../helpers/repositoryDirectory'

const created = { ownerId: 0, repositoryId: 0, handle: '', name: '', diskPath: '', temp: '', tagged: '', head: '' }
const DEFINITION_SHA = 'd'.repeat(40)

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

async function runOf(id: number | undefined): Promise<any> {
  return db
    .selectFrom('workflow_runs')
    .select(['head_sha', 'definition_sha', 'event_ref'])
    .where('id', '=', Number(id))
    .executeTakeFirst()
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

    created.temp = mkdtempSync(join(tmpdir(), 'event-head-'))
    created.handle = unique('evh')

    const owner: any = await db.insertInto('users')
      .values({ name: 'Event Head', email: `${created.handle}@example.com`, handle: created.handle, password: 'x' })
      .returning(['id']).executeTakeFirst()
    created.ownerId = Number(owner?.id)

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
    await git(work, 'commit', '-m', 'tagged')
    created.tagged = await git(work, 'rev-parse', 'HEAD')
    await git(work, 'tag', '-a', 'v1.0.0', '-m', 'v1.0.0')
    writeFileSync(join(work, 'b.txt'), 'b\n')
    await git(work, 'add', '.')
    await git(work, 'commit', '-m', 'later')
    created.head = await git(work, 'rev-parse', 'HEAD')
    await git(work, 'push', created.diskPath, 'main', '--tags')

    await syncWorkflowFile({
      repositoryId: created.repositoryId,
      ownerType: 'user',
      ownerId: created.ownerId,
      path: '.github/workflows/events.yml',
      source: `name: Events
on:
  issues:
    types: [opened]
  release:
    types: [published]
  repository_dispatch:
  workflow_run:
    workflows: [Events]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: ./build
`,
      // A commit the branch never had, standing in for "where the file last
      // changed", so a run that checks it out is unmistakable.
      sha: DEFINITION_SHA,
    })

    available = true
  }
  catch (error) {
    console.warn(`[event-head] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 120_000)

afterAll(async () => {
  if (db && created.repositoryId)
    await rescue(() => db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute(), undefined)
  if (db && created.ownerId)
    await rescue(() => db.deleteFrom('users').where('id', '=', created.ownerId).execute(), undefined)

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

describe('a run with no push behind it', () => {
  test('an issue checks out the default branch as it is now', async () => {
    if (!available)
      return

    const outcome = await dispatch.dispatchSubject({ repositoryId: created.repositoryId, event: 'issues', activity: 'opened', subject: '7' })
    const run = await runOf(outcome.created[0])

    expect(String(run.head_sha)).toBe(created.head)
    // The definition keeps its own provenance.
    expect(String(run.definition_sha)).toBe(DEFINITION_SHA)
  }, 60_000)

  test('a published release reaches its tag through the listener, as the event is emitted', async () => {
    if (!available)
      return

    // The shape `ManageReleaseAction` emits: the subject is the repository and
    // the tag rides in `detail`. The listener used the subject id, so no tag
    // was ever found and every release was one run.
    const { handleEvent } = await import('../../app/Listeners/DispatchSubjectRuns')
    await handleEvent({
      repositoryId: created.repositoryId,
      subjectType: 'repository',
      subjectId: created.repositoryId,
      detail: 'v1.0.0',
      actorId: created.ownerId,
    }, 'release:published')

    const rows: any[] = await db
      .selectFrom('workflow_runs')
      .select(['head_sha', 'event_ref'])
      .where('repository_id', '=', created.repositoryId)
      .execute()
    const tagged = rows.filter(row => String(row.event_ref).startsWith('refs/tags/v1.0.0#'))

    expect(tagged).toHaveLength(1)
    expect(String(tagged[0].head_sha)).toBe(created.tagged)
  }, 60_000)

  test('a release checks out its tag, and is recorded against it', async () => {
    if (!available)
      return

    // Already started by the listener above, so this is a redelivery of the
    // same run: looked up by its ref rather than taken from `created`.
    await dispatch.dispatchSubject({ repositoryId: created.repositoryId, event: 'release', activity: 'published', subject: 'v1.0.0' })
    const run: any = await db
      .selectFrom('workflow_runs')
      .select(['head_sha', 'event_ref'])
      .where('repository_id', '=', created.repositoryId)
      .where('event_ref', 'like', 'refs/tags/v1.0.0#%')
      .executeTakeFirst()

    expect(String(run.head_sha)).toBe(created.tagged)
    expect(String(run.event_ref)).toStartWith('refs/tags/v1.0.0#')
  }, 60_000)

  test('a repository_dispatch and a workflow_run check out the default branch', async () => {
    if (!available)
      return

    const dispatched = await dispatch.dispatchRepositoryDispatch({ repositoryId: created.repositoryId, eventType: 'anything' })
    const run = await runOf(dispatched.created[0])

    expect(String(run.head_sha)).toBe(created.head)

    await db.updateTable('workflow_runs').set({ state: 'succeeded' }).where('id', '=', Number(dispatched.created[0])).execute()

    const followed = await dispatch.dispatchWorkflowRun({ runId: Number(dispatched.created[0]) })
    const second = await runOf(followed.created[0])

    expect(String(second.head_sha)).toBe(created.head)
  }, 60_000)
})
