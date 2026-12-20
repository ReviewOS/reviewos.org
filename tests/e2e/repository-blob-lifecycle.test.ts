/**
 * What a repository keeps in the blob store follows it: into a fork, and out
 * of the instance once it has been deleted and the retention window has run.
 *
 * Two defects, both invisible from the repository's own pages:
 *
 * - **A fork had none of its parent's large files.** LFS objects are keyed by
 *   owner and name, and forking cloned the bare repository - every pointer -
 *   but left the objects under the parent's key, so the fork's LFS endpoint
 *   answered each pointer with a 404.
 * - **A deleted repository's blobs were never removed.** Its LFS objects moved
 *   to `lfs-deleted/` and its pack cache, archive cache, write-ahead log and
 *   checkpoints stayed under its id, and the nightly sweep only ever removed
 *   the retired bare repository.
 *
 * Through the real endpoints, against a blob store in a temporary directory so
 * nothing here can touch the instance's own.
 *
 * Needs a database; skips itself without one.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { removeRepositoryDirectory, removeRepositoryOwnerDirectory } from '../helpers/repositoryDirectory'

const unique = (prefix: string): string => `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
const oid = 'ab'.padEnd(64, '7')

let available = false
let db: any = null
let server: any = null
let port = 0
let scratch = ''
let store: any = null

const created = {
  users: [] as number[],
  repositoryIds: [] as number[],
  diskPaths: [] as string[],
  retiredOwners: [] as string[],
  retired: [] as string[],
}

interface Account { id: number, handle: string, token: string }
let owner: Account
let forker: Account

async function account(prefix: string): Promise<Account> {
  const handle = unique(prefix)
  const row: any = await db.insertInto('users')
    .values({ name: 'Blob Tester', email: `${handle}@example.com`, handle, password: 'x' })
    .returning(['id']).executeTakeFirst()
  const id = Number(row.id)
  created.users.push(id)

  const { createToken } = await import('@stacksjs/auth')
  const issued: any = await createToken(id, 'repository blob lifecycle test')

  return { id, handle, token: String(issued?.plainTextToken ?? issued?.token ?? issued) }
}

/** A repository with one commit, owned by `who`. */
async function repository(who: Account, name: string): Promise<{ id: number, path: string }> {
  const { repositoryPath } = await import('../../app/Actions/Git/storage')
  const { initBare } = await import('../../app/Actions/Git/git')
  const { createCommit } = await import('../../app/Actions/Git/write')

  const resolved = repositoryPath(who.handle, name)
  const row: any = await db.insertInto('repositories').values({
    owner_type: 'user',
    owner_id: who.id,
    name,
    visibility: 'public',
    default_branch: 'main',
    disk_path: resolved.relative!,
  }).returning(['id']).executeTakeFirst()

  created.repositoryIds.push(Number(row.id))
  created.diskPaths.push(resolved.path!)

  await initBare(resolved.path!, 'main')
  const commit = await createCommit(resolved.path!, {
    branch: 'main',
    parentSha: null,
    expectedBranchSha: null,
    message: 'track a large file',
    author: { name: 'Fixture', email: 'fixture@example.com' },
    files: { 'art.psd': `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize 5\n` },
  })
  if (!commit.ok)
    throw new Error(`could not commit: ${commit.error}`)

  return { id: Number(row.id), path: resolved.path! }
}

async function post(path: string, who: Account, body: Record<string, string>): Promise<{ status: number, body: any }> {
  const answer = await fetch(`http://127.0.0.1:${port}/api${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Authorization': `Bearer ${who.token}` },
    body: new URLSearchParams(body),
  })

  return { status: answer.status, body: await answer.json().catch(() => null) }
}

async function keys(prefix: string): Promise<string[]> {
  return (await store.list(prefix)).map((entry: any) => entry.key).sort()
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    const { route } = await import('@stacksjs/router')
    await injectGlobalAutoImports()
    db = (globalThis as any).db
    await db.selectFrom('users').select(['id']).limit(1).execute()

    scratch = mkdtempSync(join(tmpdir(), 'reviewos-blob-lifecycle-'))
    const { LocalBlobStore, useBlobStore } = await import('../../app/Actions/Git/blobs')
    store = new LocalBlobStore(join(scratch, 'blobs'))
    useBlobStore(store)

    await route.importRoutes()
    server = await route.serve({ port: 0, hostname: '127.0.0.1' })
    port = Number(server?.port ?? server?.server?.port ?? 0)
    if (!port)
      throw new Error('the router did not report a port')

    owner = await account('blobown')
    forker = await account('blobfrk')

    available = true
  }
  catch (error) {
    console.warn(`[repository-blob-lifecycle] skipping: ${error instanceof Error ? error.message : String(error)}`)
  }
}, 120_000)

afterAll(async () => {
  const { useBlobStore } = await import('../../app/Actions/Git/blobs')
  useBlobStore(null)
  server?.stop?.(true)

  for (const id of created.repositoryIds)
    await db?.deleteFrom('repositories').where('id', '=', id).execute()
  if (created.users.length > 0)
    await db?.deleteFrom('users').where('id', 'in', created.users).execute()

  // Only what this file made, by the names it made them with.
  for (const path of created.diskPaths) {
    removeRepositoryDirectory(path)
    removeRepositoryOwnerDirectory(path)
  }
  // A retired repository the sweep did not remove, because it failed: by the
  // exact path the delete reported, and only under the retired root.
  const { DELETED_DIRECTORY } = await import('../../app/Actions/Repo/settings')
  for (const directory of created.retired) {
    if (directory.startsWith(`${resolve(DELETED_DIRECTORY)}/`) && directory.endsWith('.git'))
      rmSync(directory, { recursive: true, force: true })
  }
  for (const directory of created.retiredOwners) {
    // The owner's retired directory: emptied by the sweep under test, so only
    // ever removed when it is empty.
    try {
      if (existsSync(directory) && readdirSync(directory).length === 0)
        rmdirSync(directory)
    }
    catch {}
  }
  if (scratch)
    rmSync(scratch, { recursive: true, force: true })
})

describe('a fork', () => {
  test('can serve every large file its parent could', async () => {
    if (!available)
      return

    const { blobObjectStore, lfsPrefix } = await import('../../app/Actions/Git/lfs')
    const name = unique('art')
    await repository(owner, name)
    await store.put(`${lfsPrefix(owner.handle, name)}/${oid.slice(0, 2)}/${oid.slice(2, 4)}/${oid}`, 'bytes')

    const forked = await post('/repos/forks', forker, { owner: owner.handle, repo: name })
    expect(forked.status).toBe(201)

    const { repositoryPath } = await import('../../app/Actions/Git/storage')
    const forkPath = repositoryPath(forker.handle, String(forked.body.name)).path!
    created.diskPaths.push(forkPath)
    created.repositoryIds.push(Number(forked.body.id))

    // What the fork's LFS endpoint is built on, asked for the pointer's object.
    const found = await blobObjectStore(forker.handle, String(forked.body.name)).lookup(oid)
    expect(found).toEqual({ oid, size: 5 } as any)

    // A copy, not a move: the parent still has its own.
    expect(await blobObjectStore(owner.handle, name).lookup(oid)).not.toBeNull()
  }, 120_000)
})

describe('a deleted repository', () => {
  test('leaves its id beside it, and the sweep removes everything that id kept', async () => {
    if (!available)
      return

    const { lfsPrefix } = await import('../../app/Actions/Git/lfs')
    const { DELETED_DIRECTORY } = await import('../../app/Actions/Repo/settings')
    const { RETIRED_MARKER } = await import('../../app/Actions/Repo/retiredData')
    const { sweepRetiredOwner } = await import('../../app/Jobs/RepositoryMaintenanceJob')

    const name = unique('gone')
    const { id } = await repository(owner, name)
    created.retiredOwners.push(resolve(DELETED_DIRECTORY, owner.handle))

    const kept = [
      `packs/${id}/aa/${'a'.repeat(64)}.pack`,
      `archives/${id}/bb/cc/${'b'.repeat(40)}.0000.zip`,
      `wal/${id}/000000000001.bundle`,
      `wal/${id}/checkpoints/000000000001.bundle`,
    ]
    for (const key of kept)
      await store.put(key, 'cached')
    await store.put(`${lfsPrefix(owner.handle, name)}/${oid.slice(0, 2)}/${oid.slice(2, 4)}/${oid}`, 'bytes')

    // A neighbour whose id starts with this one's digits, which a sweep that
    // matched by string prefix would take with it.
    const neighbour = `packs/${id}0/aa/${'c'.repeat(64)}.pack`
    await store.put(neighbour, 'somebody else')

    const deleted = await post('/repos/delete', owner, { owner: owner.handle, repo: name, confirm: name })
    expect(deleted.status).toBe(200)

    // The marker names the id, which nothing else left can.
    const retired = resolve(String(deleted.body?.recoverable_at))
    created.retired.push(retired)
    const marker = JSON.parse(await Bun.file(join(retired, RETIRED_MARKER)).text())
    expect(marker.repositoryId).toBe(id)
    expect(marker.onDisk).toBe(true)

    // Inside the window nothing goes.
    const early = await sweepRetiredOwner(dirname(retired), { retentionDays: 30, store })
    expect(early.removed).toBe(0)
    expect(existsSync(retired)).toBe(true)
    expect(await keys(`wal/${id}`)).toHaveLength(2)

    // Past it, the directory and every blob under its id.
    const swept = await sweepRetiredOwner(dirname(retired), { retentionDays: 0, store, nowMs: Date.now() + 1000 })
    expect(swept.removed).toBe(1)
    expect(swept.blobsRemoved).toBe(kept.length)
    expect(existsSync(retired)).toBe(false)
    for (const prefix of [`packs/${id}`, `archives/${id}`, `wal/${id}`])
      expect(await keys(prefix)).toEqual([])
    expect(await keys(`packs/${id}0`)).toEqual([neighbour])
  }, 120_000)

  test('its large files are swept on the same window, and nothing unrecognised is', async () => {
    if (!available)
      return

    const { sweepRetiredLfs } = await import('../../app/Actions/Repo/retiredData')
    const day = 24 * 60 * 60 * 1000
    const now = Date.now()
    const object = `${oid.slice(0, 2)}/${oid.slice(2, 4)}/${oid}`

    const old = `lfs-deleted/${owner.handle}/old.${now - 31 * day}/${object}`
    const recent = `lfs-deleted/${owner.handle}/recent.${now - day}/${object}`
    const strange = `lfs-deleted/${owner.handle}/no-timestamp/${object}`
    for (const key of [old, recent, strange])
      await store.put(key, 'bytes')

    const swept = await sweepRetiredLfs(store, { retentionDays: 30, nowMs: now })

    expect(swept.lfsRemoved).toBeGreaterThanOrEqual(1)
    const left = await keys(`lfs-deleted/${owner.handle}`)
    expect(left).not.toContain(old)
    expect(left).toContain(recent)
    expect(left).toContain(strange)
  }, 60_000)
})
