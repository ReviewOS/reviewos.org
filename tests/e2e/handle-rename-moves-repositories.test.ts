// A handle change moves the owner's repositories with it.
//
// A repository lives on disk at `{owner handle}/{name}.git`, and every read
// resolves it from the handle. Renaming used to be one UPDATE, so the next
// request looked under the new handle, found nothing, and every repository the
// owner had was unreachable until somebody moved the directories by hand.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { rm, rmdir } from 'node:fs/promises'

const created = { userId: 0, token: '', handles: [] as string[], name: '', repositoryId: 0, orgId: 0, orgHandles: [] as string[], orgRepositoryId: 0 }
let available = false
let port = 0
let server: any = null
let repositoryPath: (owner: string, name: string) => { ok: boolean, path?: string | null, relative?: string | null }

const unique = (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 8)}`

async function bare(owner: string, name: string): Promise<void> {
  const path = repositoryPath(owner, name).path!
  const proc = Bun.spawn(['git', 'init', '--bare', '--quiet', '--initial-branch=main', path], { stdout: 'ignore', stderr: 'pipe' })
  if (await proc.exited !== 0)
    throw new Error(`git init failed: ${await new Response(proc.stderr).text()}`)
}

async function post(path: string, body: Record<string, unknown>): Promise<{ status: number, body: any }> {
  const answer = await fetch(`http://127.0.0.1:${port}/api${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'Authorization': `Bearer ${created.token}` },
    body: JSON.stringify(body),
  })
  return { status: answer.status, body: await answer.json().catch(() => null) }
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
    repositoryPath = (await import('../../app/Actions/Git/storage')).repositoryPath

    const handle = unique('mv')
    created.handles.push(handle)
    const user: any = await db.insertInto('users')
      .values({ name: 'Mover', email: `${handle}@example.com`, handle, password: 'x' })
      .returning(['id']).executeTakeFirst()
    created.userId = Number(user?.id)

    created.name = unique('code')
    const repository: any = await db.insertInto('repositories')
      .values({ owner_type: 'user', owner_id: created.userId, name: created.name, visibility: 'public', default_branch: 'main', disk_path: `${handle}/${created.name}.git` })
      .returning(['id']).executeTakeFirst()
    created.repositoryId = Number(repository?.id)
    await bare(handle, created.name)

    const orgHandle = unique('mvorg')
    created.orgHandles.push(orgHandle)
    const organization: any = await db.insertInto('organizations')
      .values({ handle: orgHandle, name: 'Mover Org' })
      .returning(['id']).executeTakeFirst()
    created.orgId = Number(organization?.id)
    await db.insertInto('org_members').values({ organization_id: created.orgId, user_id: created.userId, role: 'owner', joined_at: new Date().toISOString() }).execute()
    const orgRepository: any = await db.insertInto('repositories')
      .values({ owner_type: 'organization', owner_id: created.orgId, name: created.name, visibility: 'public', default_branch: 'main', disk_path: `${orgHandle}/${created.name}.git` })
      .returning(['id']).executeTakeFirst()
    created.orgRepositoryId = Number(orgRepository?.id)
    await bare(orgHandle, created.name)

    const { createToken } = await import('@stacksjs/auth')
    const issued: any = await createToken(created.userId, 'handle rename test')
    created.token = String(issued?.plainTextToken ?? issued?.token ?? issued)

    available = Boolean(port && created.repositoryId && created.orgRepositoryId && created.token)
  }
  catch (error) {
    console.warn(`[handle-rename] skipping: ${error instanceof Error ? error.message : String(error)}`)
  }
}, 120_000)

afterAll(async () => {
  const db = (globalThis as any).db

  // Only what this file made, by the names it made them with.
  for (const handle of [...created.handles, ...created.orgHandles]) {
    const resolved = repositoryPath?.(handle, created.name)
    if (resolved?.ok && resolved.path) {
      await rm(resolved.path, { recursive: true, force: true }).catch(() => undefined)
      // The handle's own folder, and only if that left it empty.
      await rmdir(dirname(resolved.path)).catch(() => undefined)
    }
  }

  try {
    await db.deleteFrom('repositories').where('id', 'in', [created.repositoryId, created.orgRepositoryId].filter(Boolean)).execute()
    if (created.orgId) {
      await db.deleteFrom('org_members').where('organization_id', '=', created.orgId).execute()
      await db.deleteFrom('organizations').where('id', '=', created.orgId).execute()
    }
    if (created.userId)
      await db.deleteFrom('users').where('id', '=', created.userId).execute()
  }
  catch { /* nothing else to release */ }

  try { server?.stop?.(true) }
  catch { /* already down */ }
})

describe('changing a handle', () => {
  test('moves a user\'s repositories to the new handle', async () => {
    if (!available)
      return

    const from = created.handles[0]!
    const to = unique('moved')
    created.handles.push(to)

    const answer = await post('/user/profile', { handle: to })
    expect(answer.status).toBe(200)

    expect(existsSync(repositoryPath(to, created.name).path!)).toBe(true)
    expect(existsSync(repositoryPath(from, created.name).path!)).toBe(false)

    const row: any = await (globalThis as any).db.selectFrom('repositories').select(['disk_path']).where('id', '=', created.repositoryId).executeTakeFirst()
    expect(String(row.disk_path)).toBe(repositoryPath(to, created.name).relative!)
  }, 30_000)

  test('and an organization\'s', async () => {
    if (!available)
      return

    const from = created.orgHandles[0]!
    const to = unique('movedorg')
    created.orgHandles.push(to)

    const answer = await post('/orgs/update', { organization_id: created.orgId, handle: to })
    expect(answer.status).toBe(200)

    expect(existsSync(repositoryPath(to, created.name).path!)).toBe(true)
    expect(existsSync(repositoryPath(from, created.name).path!)).toBe(false)

    const org: any = await (globalThis as any).db.selectFrom('organizations').select(['handle']).where('id', '=', created.orgId).executeTakeFirst()
    expect(String(org.handle)).toBe(to)
  }, 30_000)

  test('changes nothing when a repository cannot be moved', async () => {
    if (!available)
      return

    // Something already sits where the repository would go.
    const current = created.handles.at(-1)!
    const blocked = unique('blocked')
    created.handles.push(blocked)
    await bare(blocked, created.name)

    const answer = await post('/user/profile', { handle: blocked })
    expect(answer.status).toBe(409)

    const row: any = await (globalThis as any).db.selectFrom('users').select(['handle']).where('id', '=', created.userId).executeTakeFirst()
    expect(String(row.handle)).toBe(current)
    expect(existsSync(repositoryPath(current, created.name).path!)).toBe(true)
  }, 30_000)
})
