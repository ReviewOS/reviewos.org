// Who may change what about a repository, and what an archived one still allows.
//
// `tests/unit/permissions.test.ts` pins the ability table. This drives the
// endpoints, because each rule here was right in the table and wrong at the
// door: visibility and deploy keys sat behind a maintain-level ability, an
// archived repository kept publishing releases because that ability was exempt
// from the freeze, the release list decided who sees drafts with a query of its
// own, and a rename that only changed case was refused as a clash with itself.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { rescue } from '@stacksjs/error-handling'
import { removeRepositoryDirectory, removeRepositoryOwnerDirectory } from '../helpers/repositoryDirectory'

const created = {
  ownerId: 0,
  maintainerId: 0,
  writerId: 0,
  handle: '',
  name: '',
  repositoryId: 0,
  diskPath: '',
  tokens: { owner: '', maintainer: '', writer: '' },
}

let available = false
let port = 0
let server: any = null
let db: any = null

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

type Who = keyof typeof created.tokens

async function call(who: Who, method: string, path: string, body: Record<string, string> = {}): Promise<{ status: number, body: any }> {
  const query = new URLSearchParams({ owner: created.handle, repo: created.name, ...body })
  const answer = await fetch(`http://127.0.0.1:${port}${path}${method === 'GET' ? `?${query.toString()}` : ''}`, {
    method,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json',
      'Authorization': `Bearer ${created.tokens[who]}`,
    },
    body: method === 'GET' ? undefined : query.toString(),
  })

  return { status: answer.status, body: await answer.json().catch(() => null) }
}

beforeAll(async () => {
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

    const { createToken } = await import('@stacksjs/auth')
    const { repositoryPath } = await import('../../app/Actions/Git/storage')
    const { initBare } = await import('../../app/Actions/Git/git')

    const person = async (prefix: string): Promise<{ id: number, token: string, handle: string }> => {
      const handle = unique(prefix)
      const row: any = await db.insertInto('users')
        .values({ name: 'Authority', email: `${handle}@example.com`, handle, password: 'x' })
        .returning(['id']).executeTakeFirst()
      const issued: any = await createToken(Number(row?.id), 'repository authority test')

      return { id: Number(row?.id), token: String(issued?.plainTextToken ?? issued?.token ?? issued), handle }
    }

    const owner = await person('rauth')
    const maintainer = await person('rauthm')
    const writer = await person('rauthw')

    created.ownerId = owner.id
    created.handle = owner.handle
    created.maintainerId = maintainer.id
    created.writerId = writer.id
    created.tokens = { owner: owner.token, maintainer: maintainer.token, writer: writer.token }

    // Mixed case on purpose, for the rename and the view's disk path below.
    created.name = unique('Widgets')
    const resolved = repositoryPath(created.handle, created.name)
    created.diskPath = resolved.path!

    const repository: any = await db.insertInto('repositories').values({
      owner_type: 'user',
      owner_id: created.ownerId,
      name: created.name,
      description: 'created by the repository authority test',
      visibility: 'public',
      default_branch: 'main',
      disk_path: resolved.relative!,
    }).returning(['id']).executeTakeFirst()

    created.repositoryId = Number(repository?.id)

    mkdirSync(resolve(created.diskPath, '..'), { recursive: true })
    await initBare(created.diskPath, 'main')

    for (const [userId, permission] of [[created.maintainerId, 'maintain'], [created.writerId, 'write']] as Array<[number, string]>)
      await db.insertInto('repo_collaborators').values({ repository_id: created.repositoryId, user_id: userId, permission }).execute()

    await db.insertInto('releases').values({
      repository_id: created.repositoryId,
      user_id: created.ownerId,
      tag_name: 'v9.9.9',
      version: 'v9.9.9',
      name: 'Half-written',
      notes: 'not ready',
      status: 'draft',
      external_id: '',
    }).execute()

    available = true
  }
  catch (error) {
    console.warn(`[repository-authority] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 180_000)

afterAll(async () => {
  try { server?.stop?.(true) }
  catch { /* already down */ }

  try {
    if (created.repositoryId) {
      await rescue(() => db.deleteFrom('releases').where('repository_id', '=', created.repositoryId).execute(), undefined)
      await rescue(() => db.deleteFrom('repo_collaborators').where('repository_id', '=', created.repositoryId).execute(), undefined)
      await rescue(() => db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute(), undefined)
    }

    for (const id of [created.ownerId, created.maintainerId, created.writerId].filter(Boolean))
      await rescue(() => db.deleteFrom('users').where('id', '=', id).execute(), undefined)
  }
  catch { /* the next run uses fresh names */ }

  if (created.diskPath) {
    removeRepositoryDirectory(created.diskPath)

    try {
      removeRepositoryOwnerDirectory(created.diskPath)
    }
    catch { /* somebody else's repository lives there too */ }
  }
})

describe('visibility and deploy keys', () => {
  test('a maintainer changes the description, and not who can see the repository', async () => {
    if (!available)
      return

    expect((await call('maintainer', 'POST', '/api/repos/settings', { description: 'maintained' })).status).toBe(200)
    expect((await call('maintainer', 'POST', '/api/repos/settings', { visibility: 'private' })).status).toBe(403)

    const row: any = await db.selectFrom('repositories').select(['visibility']).where('id', '=', created.repositoryId).executeTakeFirst()
    expect(String(row.visibility)).toBe('public')
  }, 60_000)

  test('the owner can, and sending the visibility it already has is not a change', async () => {
    if (!available)
      return

    expect((await call('maintainer', 'POST', '/api/repos/settings', { visibility: 'public', description: 'same' })).status).toBe(200)
    expect((await call('owner', 'POST', '/api/repos/settings', { visibility: 'private' })).status).toBe(200)
    expect((await call('owner', 'POST', '/api/repos/settings', { visibility: 'public' })).status).toBe(200)
  }, 60_000)

  test('a maintainer cannot add a deploy key, which is a machine collaborator', async () => {
    if (!available)
      return

    expect((await call('maintainer', 'POST', '/api/repos/deploy-keys', { operation: 'create', title: 'ci', key: 'not a key' })).status).toBe(403)
    // The owner gets past the door and is refused on the key instead.
    expect((await call('owner', 'POST', '/api/repos/deploy-keys', { operation: 'create', title: 'ci', key: 'not a key' })).status).toBe(422)
  }, 60_000)
})

describe('drafts in the release list', () => {
  test('are shown to whoever may edit releases, and not to a writer', async () => {
    if (!available)
      return

    const tags = (answer: { body: any }) => (answer.body?.releases ?? []).map((release: any) => release.tag_name)

    expect(tags(await call('owner', 'GET', '/api/repos/releases'))).toContain('v9.9.9')
    expect(tags(await call('maintainer', 'GET', '/api/repos/releases'))).toContain('v9.9.9')
    // Write was enough for the list's own query and not for the releases page.
    expect(tags(await call('writer', 'GET', '/api/repos/releases'))).not.toContain('v9.9.9')
  }, 60_000)
})

describe('an archived repository', () => {
  test('publishes no release, and can still be unarchived', async () => {
    if (!available)
      return

    expect((await call('owner', 'POST', '/api/repos/settings', { is_archived: 'true' })).status).toBe(200)

    try {
      expect((await call('owner', 'POST', '/api/repos/releases', { operation: 'delete', tag_name: 'v9.9.9' })).status).toBe(409)
      expect((await call('owner', 'POST', '/api/repos/settings', { description: 'frozen?' })).status).toBe(409)
    }
    finally {
      expect((await call('owner', 'POST', '/api/repos/settings', { is_archived: 'false' })).status).toBe(200)
    }

    const row: any = await db.selectFrom('repositories').select(['is_archived']).where('id', '=', created.repositoryId).executeTakeFirst()
    expect(Boolean(row.is_archived)).toBe(false)
  }, 60_000)
})

describe('the repository’s name', () => {
  test('can change case alone, which is not a clash with itself', async () => {
    if (!available)
      return

    const { repositoryPath } = await import('../../app/Actions/Git/storage')
    const renamed = created.name.toLowerCase()
    const answer = await call('owner', 'POST', '/api/repos/settings', { name: renamed })

    expect(answer.status).toBe(200)

    created.name = renamed
    created.diskPath = repositoryPath(created.handle, renamed).path!
  }, 60_000)

  test('and a page reads the directory the row names, however the URL spells it', async () => {
    if (!available)
      return

    // Back to mixed case, so the URL's spelling below differs from the row's.
    const { repositoryPath } = await import('../../app/Actions/Git/storage')
    const stored = `W${created.name.slice(1)}`
    expect((await call('owner', 'POST', '/api/repos/settings', { name: stored })).status).toBe(200)
    created.name = stored
    created.diskPath = repositoryPath(created.handle, stored).path!

    const { repositoryForView } = await import('../../app/Actions/Repo/forView')
    const view = await repositoryForView(created.handle, stored.toUpperCase(), null)

    expect(view).not.toBeNull()
    expect(view!.diskPath).toBe(created.diskPath)
  }, 60_000)
})
