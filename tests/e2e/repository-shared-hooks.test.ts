/**
 * Every way a repository arrives on disk connects it to the shared hooks.
 *
 * `core.hooksPath` was set by creating a repository and by forking one, and by
 * `buddy git:hooks` at deploy. A mirror (`buddy mirror:add`), a profile page
 * (`seedProfile`, which runs on every deploy) and a repository a node rebuilt
 * from the blob store (`materialize`) were made without it, and so ran no
 * hooks at all until the next deploy: a push to one was not checked against
 * branch protection, not scanned for secrets, and not recorded - no pull
 * request head moved and no check started. git reports none of that, because
 * from its side there were simply no hooks to run.
 *
 * The import path is covered beside its own fix, in
 * `import-private-clone.test.ts`.
 *
 * Needs a database; skips itself without one.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { removeRepositoryDirectory, removeRepositoryOwnerDirectory } from '../helpers/repositoryDirectory'

const handle = `hooked${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
const sharedHooks = resolve(process.cwd(), 'storage/git-hooks')

let available = false
let db: any = null
let scratch = ''
const created = { userId: 0, repositoryIds: [] as number[], diskPaths: [] as string[] }

function hooksPathOf(gitDir: string): string {
  return String(spawnSync('git', ['--git-dir', gitDir, 'config', 'core.hooksPath'], { encoding: 'utf8' }).stdout ?? '').trim()
}

async function rowsNamed(name: string): Promise<void> {
  const rows: any[] = await db.selectFrom('repositories').select(['id']).where('owner_id', '=', created.userId).where('owner_type', '=', 'user').where('name', '=', name).execute()
  created.repositoryIds.push(...rows.map(row => Number(row.id)))
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    await injectGlobalAutoImports()
    db = (globalThis as any).db
    await db.selectFrom('repositories').select(['id']).limit(1).execute()

    const user: any = await db.insertInto('users')
      .values({ name: 'Hooks Tester', email: `${handle}@example.com`, handle, password: 'x' })
      .returning(['id']).executeTakeFirst()
    created.userId = Number(user.id)

    scratch = mkdtempSync(join(tmpdir(), 'reviewos-shared-hooks-'))
    available = true
  }
  catch (error) {
    console.warn(`[repository-shared-hooks] skipping: ${error instanceof Error ? error.message : String(error)}`)
  }
}, 60_000)

afterAll(async () => {
  const { useBlobStore } = await import('../../app/Actions/Git/blobs')
  useBlobStore(null)

  // Mirrors and refs go with their repository, by foreign key.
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

describe('a repository made outside create and fork', () => {
  test('a profile page is connected to the shared hooks', async () => {
    if (!available)
      return

    const { repositoryPath } = await import('../../app/Actions/Git/storage')
    const { seedProfile } = await import('../../app/Actions/Profile/seed')
    created.diskPaths.push(repositoryPath(handle, '.profile').path!)

    const outcome = await seedProfile({ owner: handle, content: '# Hooked\n' })
    await rowsNamed('.profile')

    expect(outcome.done).toBe('seeded')
    expect(hooksPathOf(repositoryPath(handle, '.profile').path!)).toBe(sharedHooks)
  }, 60_000)

  test('a mirror is connected to the shared hooks', async () => {
    if (!available)
      return

    const { repositoryPath } = await import('../../app/Actions/Git/storage')
    const { addMirror } = await import('../../app/Commands/MirrorAdd')
    const name = `mirrored${Date.now()}`
    created.diskPaths.push(repositoryPath(handle, name).path!)

    // `private` so nothing asks GitHub whether the upstream is public.
    await addMirror({ remote: 'acme/upstream', owner: handle, name, private: true, quiet: true })
    await rowsNamed(name)

    expect(hooksPathOf(repositoryPath(handle, name).path!)).toBe(sharedHooks)
  }, 60_000)

  test('a repository a node rebuilds is connected to the shared hooks', async () => {
    if (!available)
      return

    const { LocalBlobStore, useBlobStore } = await import('../../app/Actions/Git/blobs')
    const { materialize } = await import('../../app/Actions/Git/materialize')

    // An empty store: the ledger names a ref whose objects never arrive, which
    // is enough to make the node create the repository, and is all this asks.
    useBlobStore(new LocalBlobStore(join(scratch, 'blobs')))

    const name = `rebuilt${Date.now()}`
    const row: any = await db.insertInto('repositories').values({
      owner_type: 'user',
      owner_id: created.userId,
      name,
      visibility: 'public',
      default_branch: 'main',
      disk_path: `${handle}/${name}.git`,
    }).returning(['id']).executeTakeFirst()
    const id = Number(row.id)
    created.repositoryIds.push(id)

    await db.insertInto('git_refs').values({ repository_id: id, ref: 'refs/heads/main', sha: 'a'.repeat(40), sequence: 1 }).execute()

    const rebuilt = join(scratch, 'rebuilt.git')
    const outcome = await materialize(id, rebuilt)

    expect(outcome.created).toBe(true)
    expect(hooksPathOf(rebuilt)).toBe(sharedHooks)
  }, 60_000)
})
