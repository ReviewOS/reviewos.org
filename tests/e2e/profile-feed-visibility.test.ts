/**
 * A profile shows what is public now, not what was public once.
 *
 * `activity_events.is_public` is written when the event happens. A repository
 * made private afterwards kept its issue titles and its name on every
 * contributor's profile, readable by anybody, after somebody had decided they
 * should not be. The profile feed now re-checks the repository's current
 * visibility, as the discover feed already did.
 *
 * Like the rest of tests/e2e it needs a database, and skips itself when there
 * is not one.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rescue } from '@stacksjs/error-handling'

const created = { userId: 0, handle: '', repositoryId: 0, keptId: 0, eventIds: [] as number[] }

let available = false
let db: any = null
let profileFeed: any = null

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

async function visibleTo(viewerId: number | null): Promise<string[]> {
  const page = await profileFeed({ actorId: created.userId, viewerId, limit: 50 })

  return page.entries.map((entry: any) => String(entry.target))
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    await injectGlobalAutoImports()
    db = (globalThis as any).db
    profileFeed = (await import('../../app/Actions/Feed/read')).profileFeed

    const handle = unique('feedvis')
    created.handle = handle
    const user: any = await db
      .insertInto('users')
      .values({ name: 'Feed Person', email: `${handle}@example.com`, handle, password: 'x' })
      .returning(['id'])
      .executeTakeFirst()
    created.userId = Number(user?.id)

    // Two public repositories with one event each. One is made private below.
    for (const which of ['hidden', 'kept'] as const) {
      const name = `${which}-${unique('r')}`
      const repository: any = await db
        .insertInto('repositories')
        .values({
          owner_type: 'user',
          owner_id: created.userId,
          name,
          description: 'created by the profile feed visibility end to end test',
          visibility: 'public',
          default_branch: 'main',
          disk_path: `${handle}/${name}.git`,
        })
        .returning(['id'])
        .executeTakeFirst()
      const id = Number(repository?.id)
      if (which === 'hidden')
        created.repositoryId = id
      else
        created.keptId = id

      const row: any = await db
        .insertInto('activity_events')
        .values({
          actor_id: created.userId,
          verb: 'opened_issue',
          subject_type: 'issue',
          subject_id: 1,
          repository_id: id,
          is_public: true,
          detail: JSON.stringify({ repository: `${handle}/${which}`, number: 1, title: 'A report' }),
        })
        .returning(['id'])
        .executeTakeFirst()
      created.eventIds.push(Number(row?.id))
    }

    available = Boolean(created.repositoryId && created.eventIds.length === 2)
  }
  catch (error) {
    console.warn('[profile feed] skipped:', error instanceof Error ? error.message : error)
    available = false
  }
})

afterAll(async () => {
  if (!db || !created.userId)
    return

  await rescue(() => db.deleteFrom('activity_events').where('actor_id', '=', created.userId).execute(), undefined)
  await rescue(() => db.deleteFrom('repositories').where('id', 'in', [created.repositoryId, created.keptId]).execute(), undefined)
  await db.deleteFrom('users').where('id', '=', created.userId).execute()
})

describe('a profile feed', () => {
  test('shows public activity while the repository is public', async () => {
    if (!available)
      return

    expect((await visibleTo(null)).sort()).toEqual([`${created.handle}/hidden#1`, `${created.handle}/kept#1`])
  })

  test('drops it for everybody else once the repository is private', async () => {
    if (!available)
      return

    await db.updateTable('repositories').set({ visibility: 'private' }).where('id', '=', created.repositoryId).execute()

    expect(await visibleTo(null)).toEqual([`${created.handle}/kept#1`])
  })

  test('still shows all of it to its owner', async () => {
    if (!available)
      return

    expect((await visibleTo(created.userId)).sort()).toEqual([`${created.handle}/hidden#1`, `${created.handle}/kept#1`])
  })
})
