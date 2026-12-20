// Link-preview cards are drawn once per thing, not once per spelling of its URL.
//
// The repository lookup ignores case, so `/Acme/Widgets` and `/acme/WIDGETS`
// reach the same row. The card used to print the URL's spelling, which made
// every variant different copy, a different cache key, and another PNG drawn
// and kept for good. And the cache had no bound at all.
//
// Needs a database for the first half and skips it loudly when there is not
// one; the cache half runs in a directory this test makes and removes by name.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const created = { userId: 0, repositoryId: 0, handle: '', name: '' }
let available = false

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    await injectGlobalAutoImports()
    const db = (globalThis as any).db

    created.handle = unique('ogc')
    created.name = `Widgets${unique('')}`

    const user: any = await db
      .insertInto('users')
      .values({ name: 'Card', email: `${created.handle}@example.com`, handle: created.handle, password: 'x' })
      .returning(['id'])
      .executeTakeFirst()
    created.userId = Number(user?.id)

    const repository: any = await db
      .insertInto('repositories')
      .values({
        owner_type: 'user',
        owner_id: created.userId,
        name: created.name,
        description: 'created by the og card test',
        visibility: 'public',
        default_branch: 'main',
        disk_path: `x/${unique('repo')}.git`,
      })
      .returning(['id'])
      .executeTakeFirst()
    created.repositoryId = Number(repository?.id)

    available = true
  }
  catch (error) {
    console.warn(`[og-card-canonical] skipped: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 60_000)

afterAll(async () => {
  const db = (globalThis as any).db

  if (db && created.repositoryId)
    await db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute()
  if (db && created.userId)
    await db.deleteFrom('users').where('id', '=', created.userId).execute()
})

describe('the card for a repository', () => {
  test('says the name as the row spells it, however the URL spelled it', async () => {
    if (!available)
      return

    const { cardCopyFor } = await import('../../app/Actions/Og/resolve')
    const { cardKey } = await import('../../app/Actions/Og/card')

    const asWritten = await cardCopyFor(`/${created.handle}/${created.name}`)
    const shouted = await cardCopyFor(`/${created.handle.toUpperCase()}/${created.name.toUpperCase()}`)
    const quiet = await cardCopyFor(`/${created.handle}/${created.name.toLowerCase()}`)

    expect(asWritten).not.toBeNull()
    expect(shouted).toEqual(asWritten)
    expect(quiet).toEqual(asWritten)
    expect(asWritten!.eyebrow).toBe(created.handle)
    expect(asWritten!.title).toBe(created.name)

    // One key, so one file in the cache.
    expect(cardKey(shouted!)).toBe(cardKey(asWritten!))
  })
})

describe('the card cache', () => {
  const dir = join('/private/tmp/claude-501/s/258056076400/scratchpad', `og-cache-${process.pid}`)

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test('is pruned to under its cap, least recently used first, and only of its own files', async () => {
    const { pruneCardCache } = await import('../../app/Actions/Og/card')
    mkdirSync(dir, { recursive: true })

    const names: string[] = []
    const now = Date.now() / 1000

    for (let i = 0; i < 25; i++) {
      const name = `${i.toString(16).padStart(32, '0')}.png`
      writeFileSync(join(dir, name), 'png')
      // Oldest first: file 0 was used longest ago.
      utimesSync(join(dir, name), now - 1000 + i, now - 1000 + i)
      names.push(name)
    }
    writeFileSync(join(dir, 'README'), 'not a card')

    const removed = await pruneCardCache(dir, 20)
    const left = readdirSync(dir)

    expect(removed).toBe(7)
    expect(left).toContain('README')
    expect(left.filter(name => name.endsWith('.png')).sort()).toEqual(names.slice(7).sort())
  })

  test('the endpoint is throttled', async () => {
    const routes = await Bun.file(new URL('../../routes/api.ts', import.meta.url)).text()

    expect(routes).toMatch(/route\.get\('\/og', 'Actions\/Og\/SocialCardAction'\)\.middleware\('throttle:/)
  })
})
