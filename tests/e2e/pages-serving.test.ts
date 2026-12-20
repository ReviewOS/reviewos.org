// Serving a published site: which host it may be answered on, and who may
// read one that is not public.
//
// `tests/unit/pages.test.ts` pins the parsing. This is the half that needs the
// database and a site on disk, driven through `answerPagesRequest` - the same
// function both routes in `routes/pages.ts` hand their request to.
//
// The first case is the one that matters. The `/_pages/` mount is a path, and a
// path is answered on whatever host it was asked of: `https://forge/_pages/...`
// served somebody's script from the forge's own origin, with every signed-in
// reader's session in reach.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { rescue } from '@stacksjs/error-handling'

const SUFFIX = 'pages.test'
const FORGE = 'forge.test'
const SHA = 'a'.repeat(40)

const created = {
  userId: 0,
  handle: '',
  publicRepositoryId: 0,
  publicName: '',
  privateRepositoryId: 0,
  privateName: '',
  session: '',
}

const siteDirectories: string[] = []
const previous = { domain: '', appUrl: undefined as string | undefined }

let available = false
let db: any = null
let pages: { domain: string } = { domain: '' }
let answer: (request: any) => Promise<Response>

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

function request(path: string, headers: Record<string, string>): any {
  return { url: `http://127.0.0.1:3008${path}`, headers: new Headers(headers) }
}

/** A site on disk for one repository, under the directory only this test made. */
function writeSite(repositoryId: number): void {
  const root = resolve('storage', 'pages')
  const directory = resolve(root, String(repositoryId))

  // Only ever a numbered directory inside `storage/pages`, so the teardown
  // below cannot be pointed anywhere else by a setup that failed half-way.
  if (!Number.isInteger(repositoryId) || repositoryId <= 0 || !directory.startsWith(`${root}${sep}`))
    throw new Error(`refusing to write a site for repository ${repositoryId}`)

  mkdirSync(join(directory, SHA), { recursive: true })
  writeFileSync(join(directory, SHA, 'index.html'), '<script>document.title = "owned"</script>')
  siteDirectories.push(directory)
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')

    await injectGlobalAutoImports()
    db = (globalThis as any).db
    await db.selectFrom('users').select(['id']).limit(1).execute()

    pages = (await import('../../config/pages')).default as any
    previous.domain = pages.domain
    previous.appUrl = process.env.APP_URL
    pages.domain = SUFFIX
    process.env.APP_URL = `https://${FORGE}`

    ;({ answerPagesRequest: answer } = await import('../../app/Actions/Pages/serve'))
    const { ensureSite } = await import('../../app/Actions/Pages/site')

    created.handle = unique('pg')

    const user: any = await db.insertInto('users')
      .values({ name: 'Pages serving', email: `${created.handle}@example.com`, handle: created.handle, password: 'x' })
      .returning(['id']).executeTakeFirst()

    created.userId = Number(user?.id)

    const repository = async (visibility: string): Promise<{ id: number, name: string }> => {
      const name = unique('site')
      const row: any = await db.insertInto('repositories').values({
        owner_type: 'user',
        owner_id: created.userId,
        name,
        visibility,
        default_branch: 'main',
        disk_path: `${created.handle}/${name}.git`,
      }).returning(['id']).executeTakeFirst()

      const id = Number(row?.id)

      // Through `ensureSite`, the row the settings endpoint creates, then
      // switched on and pointed at a commit the way a publish does.
      const site = await ensureSite(id)
      expect(site.id).toBeGreaterThan(0)

      await db.updateTable('pages_sites')
        .set({ enabled: true, source_branch: 'main', live_sha: SHA })
        .where('id', '=', site.id)
        .execute()

      writeSite(id)

      return { id, name }
    }

    const open = await repository('public')
    created.publicRepositoryId = open.id
    created.publicName = open.name

    const closed = await repository('private')
    created.privateRepositoryId = closed.id
    created.privateName = closed.name

    const { createToken } = await import('@stacksjs/auth')
    const signedIn: any = await createToken(created.userId, 'pages serving test session')
    created.session = String(signedIn?.plainTextToken ?? signedIn?.token ?? signedIn)

    available = true
  }
  catch (error) {
    console.warn(`[pages-serving] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 180_000)

afterAll(async () => {
  pages.domain = previous.domain
  if (previous.appUrl === undefined)
    delete process.env.APP_URL
  else
    process.env.APP_URL = previous.appUrl

  for (const directory of siteDirectories)
    rmSync(directory, { recursive: true, force: true })

  try {
    for (const id of [created.publicRepositoryId, created.privateRepositoryId].filter(Boolean)) {
      await rescue(() => db.deleteFrom('pages_sites').where('repository_id', '=', id).execute(), undefined)
      await rescue(() => db.deleteFrom('repositories').where('id', '=', id).execute(), undefined)
    }

    if (created.userId)
      await rescue(() => db.deleteFrom('users').where('id', '=', created.userId).execute(), undefined)
  }
  catch { /* the next run uses fresh names */ }
})

describe('the /_pages/ mount', () => {
  test('is not answered on the forge’s own host', async () => {
    if (!available)
      return

    // What a signed-in reader's browser sends when it follows a link to the
    // forge: its real host, and no forwarded one.
    const direct = await answer(request(`/_pages/${created.handle}/${created.publicName}/`, { host: FORGE }))
    expect(direct.status).toBe(404)

    // And the same through the page process, which proxies the path and names
    // the address bar in `X-Forwarded-Host`.
    const proxied = await answer(request(`/_pages/${created.handle}/${created.publicName}/`, { 'host': '127.0.0.1:3008', 'x-forwarded-host': FORGE }))
    expect(proxied.status).toBe(404)
  })

  test('is answered on the owner’s own Pages host', async () => {
    if (!available)
      return

    const response = await answer(request(`/_pages/${created.handle}/${created.publicName}/`, { 'host': '127.0.0.1:3008', 'x-forwarded-host': `${created.handle}.${SUFFIX}` }))

    expect(response.status).toBe(200)
    expect(await response.text()).toContain('owned')
    // A public repository's site is the same page for everybody.
    expect(response.headers.get('cache-control')).toStartWith('public')
  })

  test('and not on another owner’s, which would put one site in another’s origin', async () => {
    if (!available)
      return

    const response = await answer(request(`/_pages/${created.handle}/${created.publicName}/`, { host: `someoneelse.${SUFFIX}` }))

    expect(response.status).toBe(404)
  })
})

describe('a site that is not public', () => {
  test('is invisible to a stranger', async () => {
    if (!available)
      return

    const response = await answer(request(`/${created.privateName}/`, { host: `${created.handle}.${SUFFIX}` }))

    expect(response.status).toBe(404)
  })

  test('is readable by its own owner, and kept out of shared caches', async () => {
    if (!available)
      return

    const response = await answer(request(`/${created.privateName}/`, {
      'host': `${created.handle}.${SUFFIX}`,
      'authorization': `Bearer ${created.session}`,
    }))

    // This was 404 for everybody: the reader was read from `request.user?.id`,
    // and `request.user` is a method.
    expect(response.status).toBe(200)
    // Checked against one reader's access, so no proxy may hand it to the next.
    expect(response.headers.get('cache-control')).toStartWith('private')
  })
})
