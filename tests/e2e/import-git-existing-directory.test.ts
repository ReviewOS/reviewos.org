/**
 * `buddy import:git` never deletes a directory it did not create.
 *
 * The free-name check was a database query. A directory at the destination
 * with no row behind it made the clone fail, and the failure's cleanup then
 * removed that directory - somebody's repository, deleted by an import that
 * never owned it.
 *
 * Needs a database; skips itself without one. Clones nothing: it is refused
 * before the clone starts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const handle = `impgit${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
let userId = 0
let directory = ''
let available = false

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    await injectGlobalAutoImports()
    const db = (globalThis as any).db
    const row: any = await db.insertInto('users').values({ name: 'Importer', email: `${handle}@example.com`, handle, password: 'x' }).returning(['id']).executeTakeFirst()
    userId = Number(row?.id)

    const { repositoryPath } = await import('../../app/Actions/Git/storage')
    directory = String(repositoryPath(handle, 'kept').path)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'HEAD'), 'ref: refs/heads/main\n')

    available = true
  }
  catch (error) {
    console.warn('[import:git] skipped:', error instanceof Error ? error.message : error)
  }
}, 60_000)

/** What the hooks test made, removed by exactly these names. */
let source = ''
let imported = ''

afterAll(async () => {
  const db = (globalThis as any).db
  if (userId) {
    await db?.deleteFrom('repositories').where('owner_type', '=', 'user').where('owner_id', '=', userId).execute()
    await db?.deleteFrom('users').where('id', '=', userId).execute()
  }
  if (imported)
    rmSync(imported, { recursive: true, force: true })
  if (source)
    rmSync(source, { recursive: true, force: true })

  // Only the two directories this test made, by the names it made them with.
  if (directory) {
    rmSync(directory, { recursive: true, force: true })
    // The owner directory, only if empty: rmdir refuses anything else.
    try {
      rmdirSync(join(directory, '..'))
    }
    catch {}
  }
})

describe('importing onto a directory that is already there', () => {
  test('is refused, and the directory is left exactly as it was', async () => {
    if (!available)
      return

    const { importGit } = await import('../../app/Commands/ImportGit')

    await expect(importGit('https://127.0.0.1:9/nothing.git', { owner: handle, name: 'kept' })).rejects.toThrow('already exists')
    expect(existsSync(directory)).toBe(true)
    expect(readFileSync(join(directory, 'HEAD'), 'utf8')).toBe('ref: refs/heads/main\n')
  }, 60_000)
})

/*
 * Every other way a repository arrives points it at the shared hooks; this
 * command did not, so a push into an imported repository ran no branch
 * protection and no scan, and recorded nothing, until the next deploy.
 */
describe('importing a repository', () => {
  test('connects it to the shared hooks', async () => {
    if (!available)
      return

    const { mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { importGit } = await import('../../app/Commands/ImportGit')
    const { repositoryPath } = await import('../../app/Actions/Git/storage')

    source = mkdtempSync(join(tmpdir(), 'reviewos-import-source-'))
    const run = (cwd: string, ...args: string[]) => Bun.spawnSync(['git', ...args], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })
    run(source, 'init', '-q', '-b', 'main')
    writeFileSync(join(source, 'README.md'), 'hello\n')
    run(source, 'add', '.')
    run(source, '-c', 'user.name=Importer', '-c', 'user.email=importer@example.com', 'commit', '-q', '-m', 'first')

    imported = String(repositoryPath(handle, 'arrived').path)
    await importGit(source, { owner: handle, name: 'arrived' })

    const hooks = Bun.spawnSync(['git', '--git-dir', imported, 'config', '--get', 'core.hooksPath']).stdout.toString().trim()
    expect(hooks).not.toBe('')
  }, 60_000)
})
