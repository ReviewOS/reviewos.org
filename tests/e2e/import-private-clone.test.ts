/**
 * Importing a private repository clones it, with the import's token, and the
 * result is connected to the shared hooks.
 *
 * The clone was `git clone --mirror <bare https URL>` with prompts disabled, and
 * the import token was only ever given to the API client. So a private import -
 * the reason most people migrate at all - read every issue and then failed on
 * the history with "could not read Username". And a public one that did clone
 * had no `core.hooksPath`, so it ran no branch protection, no secret scan and no
 * post-receive until the next deploy happened to repair it.
 *
 * Against a real smart-HTTP server that refuses anything without the token, so
 * a clone that succeeds is proof the credential reached git, and the server
 * reads the process list while the clone is in flight, so the token being in
 * git's arguments would be seen.
 *
 * Needs a database; skips itself without one.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import type { GitHttpServer } from '../helpers/gitHttpServer'
import { serveGitOverHttp } from '../helpers/gitHttpServer'
import { removeRepositoryDirectory, removeRepositoryOwnerDirectory } from '../helpers/repositoryDirectory'

const token = `import-secret-${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString('hex')}`
const handle = `impriv${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`

let available = false
let db: any = null
let scratch = ''
let server: GitHttpServer
let head = ''
const created = { userId: 0, repositoryIds: [] as number[], diskPaths: [] as string[] }
const previousCloneBase = process.env.GITHUB_CLONE_BASE

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' })
  if (result.status !== 0)
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)

  return result.stdout
}

/** A repository row to import into, and where its bare repository will be. */
async function repositoryRow(name: string): Promise<{ id: number, path: string }> {
  const { repositoryPath } = await import('../../app/Actions/Git/storage')
  const resolved = repositoryPath(handle, name)
  if (!resolved.ok)
    throw new Error('the destination did not resolve')

  const row: any = await db.insertInto('repositories').values({
    owner_type: 'user',
    owner_id: created.userId,
    name,
    visibility: 'private',
    default_branch: 'main',
    disk_path: resolved.relative!,
  }).returning(['id']).executeTakeFirst()

  created.repositoryIds.push(Number(row.id))
  created.diskPaths.push(resolved.path!)

  return { id: Number(row.id), path: resolved.path! }
}

async function runGitStage(repositoryId: number, presented: string | null): Promise<void> {
  const { importGit } = await import('../../app/Jobs/ImportRepositoryJob')
  const { emptyProgress } = await import('../../app/Actions/Import/plan')

  await importGit(emptyProgress(), {
    client: {} as any,
    owner: 'acme',
    name: 'private',
    repositoryId,
    claims: new Map(),
    forge: 'github',
    token: presented,
    source: 'acme/private',
  })
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    await injectGlobalAutoImports()
    db = (globalThis as any).db
    await db.selectFrom('repositories').select(['id']).limit(1).execute()

    scratch = mkdtempSync(join(tmpdir(), 'reviewos-import-private-'))

    // The upstream, on a branch that is not `main`, so the default branch
    // coming across is something the import did rather than a coincidence.
    const upstream = join(scratch, 'served', 'acme', 'private.git')
    mkdirSync(dirname(upstream), { recursive: true })
    git(scratch, 'init', '-q', '--bare', '--initial-branch=trunk', upstream)

    const work = join(scratch, 'work')
    mkdirSync(work)
    git(work, 'init', '-q', '--initial-branch=trunk')
    writeFileSync(join(work, 'README.md'), 'private\n')
    git(work, 'add', '.')
    git(work, 'commit', '-q', '-m', 'a private commit')
    git(work, 'tag', 'v1')
    git(work, 'push', '-q', upstream, 'trunk', 'v1')
    head = git(work, 'rev-parse', 'HEAD').trim()

    server = serveGitOverHttp(join(scratch, 'served'), token)
    process.env.GITHUB_CLONE_BASE = server.url

    const user: any = await db.insertInto('users')
      .values({ name: 'Private Importer', email: `${handle}@example.com`, handle, password: 'x' })
      .returning(['id']).executeTakeFirst()
    created.userId = Number(user.id)

    available = true
  }
  catch (error) {
    console.warn(`[import-private-clone] skipping: ${error instanceof Error ? error.message : String(error)}`)
  }
}, 60_000)

afterAll(async () => {
  server?.stop()

  if (previousCloneBase === undefined)
    delete process.env.GITHUB_CLONE_BASE
  else
    process.env.GITHUB_CLONE_BASE = previousCloneBase

  for (const id of created.repositoryIds)
    await db?.deleteFrom('repositories').where('id', '=', id).execute()
  if (created.userId)
    await db?.deleteFrom('users').where('id', '=', created.userId).execute()

  // Only what this file made, by the names it made them with.
  for (const path of created.diskPaths) {
    removeRepositoryDirectory(path)
    removeRepositoryOwnerDirectory(path)
  }
  if (scratch)
    rmSync(scratch, { recursive: true, force: true })
})

describe('importing a private repository', () => {
  test('clones with the token, keeps it off the command line, and connects the hooks', async () => {
    if (!available)
      return

    const { id, path } = await repositoryRow(`private${Date.now()}`)

    // git writes down every process it starts.
    const trace = join(scratch, 'trace.json')
    const previousTrace = process.env.GIT_TRACE2_EVENT
    process.env.GIT_TRACE2_EVENT = trace
    try {
      await runGitStage(id, token)
    }
    finally {
      if (previousTrace === undefined)
        delete process.env.GIT_TRACE2_EVENT
      else
        process.env.GIT_TRACE2_EVENT = previousTrace
    }

    // The fetch never leaves a repack running behind it in the worker (#34).
    const started = (await Bun.file(trace).text())
      .split('\n')
      .filter(line => line.includes('"child_start"'))
      .map(line => (JSON.parse(line).argv as string[]).join(' '))
    expect(started.some(command => command.includes('remote-http'))).toBe(true)
    expect(started.filter(command => /\b(?:maintenance|repack)\b/.test(command))).toEqual([])

    // The whole history, every ref, and the remote's default branch.
    expect(git(path, '--git-dir', path, 'rev-parse', 'refs/heads/trunk').trim()).toBe(head)
    expect(git(path, '--git-dir', path, 'rev-parse', 'refs/tags/v1').trim()).toBe(head)
    expect(git(path, '--git-dir', path, 'symbolic-ref', 'HEAD').trim()).toBe('refs/heads/trunk')

    // The credential arrived, and was never an argument anybody could read.
    expect(server.authorized).toBeGreaterThan(0)
    expect(server.leakedToArgv).toBe(false)

    // No remote pointing back upstream, and no token anywhere in the config.
    expect(git(path, '--git-dir', path, 'remote').trim()).toBe('')
    expect(await Bun.file(join(path, 'config')).text()).not.toContain(token)

    // Connected to the shared hooks, so its first push is gated and recorded.
    expect(git(path, '--git-dir', path, 'config', 'core.hooksPath').trim()).toBe(resolve(process.cwd(), 'storage/git-hooks'))

    // And the staging directory it was built in is gone.
    expect(readdirSync(dirname(path)).filter(entry => entry.includes('.importing-'))).toEqual([])
  }, 120_000)

  test('a refused credential fails the stage and leaves nothing behind', async () => {
    if (!available)
      return

    const { id, path } = await repositoryRow(`refused${Date.now()}`)

    await expect(runGitStage(id, 'not-the-token')).rejects.toThrow()

    // Nothing at the destination, so a resumed import tries again rather than
    // accepting an empty repository as the clone.
    expect(existsSync(path)).toBe(false)
    expect(readdirSync(dirname(path)).filter(entry => entry.includes('.importing-'))).toEqual([])
  }, 120_000)
})
