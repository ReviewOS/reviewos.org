// Who may do what to an issue, and what doing it leaves behind.
//
//  - Opening an issue needs only read access, so it must not carry triage with
//    it: labels and a milestone from a reader are dropped.
//  - A title is one line. A newline in one used to reach every email `Subject:`
//    header built from it.
//  - The author may reopen an issue only if they closed it themselves.
//  - Bulk triage records and notifies per issue, as one-at-a-time does.
//  - A repository keeps publishing the package names it already claimed after
//    its owner's scope changes.
//  - A pull request can be put on a project board even when its `issues` row
//    was never written.
//
// Runs against the real routes over HTTP with `ros_` tokens. Needs a database
// and skips itself loudly when there is not one.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

const created = {
  ownerId: 0,
  readerId: 0,
  handle: '',
  name: '',
  repositoryId: 0,
  ownerToken: '',
  readerToken: '',
  milestoneId: 0,
  projectId: 0,
  columnId: 0,
}

let available = false
let db: any = null
let server: any = null
let port = 0

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

async function call(method: string, path: string, token: string, body: Record<string, unknown>): Promise<{ status: number, body: any }> {
  const answer = await fetch(`http://127.0.0.1:${port}/api${path}`, {
    method,
    headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

  return { status: answer.status, body: await answer.json().catch(() => null) }
}

/** Form-encoded, the way the issue list's checkboxes post: one `numbers` per ticked box. */
async function bulk(fields: Record<string, string | number>, numbers: number[]): Promise<{ status: number, body: any }> {
  const form = new URLSearchParams({ owner: created.handle, repo: created.name })
  for (const [key, value] of Object.entries(fields))
    form.set(key, String(value))
  for (const number of numbers)
    form.append('numbers', String(number))

  const answer = await fetch(`http://127.0.0.1:${port}/api/repos/issues/bulk`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${created.ownerToken}`, 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  })

  return { status: answer.status, body: await answer.json().catch(() => null) }
}

function open(token: string, fields: Record<string, unknown>) {
  return call('POST', '/repos/issues', token, { owner: created.handle, repo: created.name, ...fields })
}

function setState(token: string, number: number, state: 'close' | 'reopen') {
  return call('PUT', '/repos/issues/state', token, { owner: created.handle, repo: created.name, number, state })
}

async function issueRow(number: number): Promise<any> {
  return db.selectFrom('issues').selectAll().where('repository_id', '=', created.repositoryId).where('number', '=', number).executeTakeFirst()
}

async function timeline(issueId: number): Promise<string[]> {
  const rows: any[] = await db.selectFrom('timeline_entries').select(['kind']).where('subject_type', '=', 'issue').where('subject_id', '=', issueId).execute()
  return rows.map(row => String(row.kind))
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
    port = Number((server as any)?.port ?? 0)

    const user = async (prefix: string): Promise<{ id: number, handle: string }> => {
      const handle = unique(prefix)
      const row: any = await db.insertInto('users').values({ name: prefix, email: `${handle}@example.com`, handle, password: 'x' }).returning(['id']).executeTakeFirst()
      return { id: Number(row?.id), handle }
    }

    const owner = await user('ipo')
    const reader = await user('ipr')
    created.ownerId = owner.id
    created.readerId = reader.id
    created.handle = owner.handle
    created.name = unique('powers')

    const repository: any = await db.insertInto('repositories').values({
      owner_type: 'user',
      owner_id: owner.id,
      name: created.name,
      visibility: 'public',
      default_branch: 'main',
      disk_path: `${owner.handle}/${created.name}.git`,
    }).returning(['id']).executeTakeFirst()
    created.repositoryId = Number(repository?.id)

    const { generateToken } = await import('../../app/Actions/Tokens/secret')
    const token = async (userId: number): Promise<string> => {
      const secret = generateToken()
      const row: any = await db.insertInto('access_tokens').values({
        user_id: userId,
        name: 'issue powers test',
        prefix: secret.prefix,
        token_hash: secret.hash,
        selection: 'all',
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      }).returning(['id']).executeTakeFirst()

      for (const [scope, level] of [['contents', 'read'], ['issues', 'write'], ['projects', 'write'], ['packages', 'write']])
        await db.insertInto('access_token_permissions').values({ access_token_id: Number(row?.id), scope, level }).execute()

      return secret.token
    }

    created.ownerToken = await token(owner.id)
    created.readerToken = await token(reader.id)

    await db.insertInto('repository_labels').values({ repository_id: created.repositoryId, name: 'security', color: 'ff0000' }).execute()
    const milestone: any = await db.insertInto('milestones').values({ repository_id: created.repositoryId, title: 'v1', state: 'open' }).returning(['id']).executeTakeFirst()
    created.milestoneId = Number(milestone?.id)

    available = true
  }
  catch (error) {
    console.warn(`[issue-powers] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 120_000)

afterAll(async () => {
  try {
    server?.stop?.()

    if (db && created.repositoryId) {
      const issues: any[] = await db.selectFrom('issues').select(['id']).where('repository_id', '=', created.repositoryId).execute()
      const issueIds = issues.map(row => Number(row.id))

      if (issueIds.length > 0)
        await db.deleteFrom('timeline_entries').where('subject_type', '=', 'issue').where('subject_id', 'in', issueIds).execute()

      for (const table of ['project_items', 'project_columns', 'projects', 'issue_labels', 'registry_packages', 'pull_requests', 'issues', 'repository_labels', 'milestones', 'activity_events']) {
        try {
          await db.deleteFrom(table).where('repository_id', '=', created.repositoryId).execute()
        }
        catch {
          // A table this instance does not have.
        }
      }

      await db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute()
    }

    const users = [created.ownerId, created.readerId].filter(Boolean)
    if (db && users.length > 0) {
      const tokens: any[] = await db.selectFrom('access_tokens').select(['id']).where('user_id', 'in', users).execute()
      if (tokens.length > 0)
        await db.deleteFrom('access_token_permissions').where('access_token_id', 'in', tokens.map(row => Number(row.id))).execute()
      await db.deleteFrom('access_tokens').where('user_id', 'in', users).execute()
      await db.deleteFrom('notifications').where('user_id', 'in', users).execute()
      for (const table of ['notification_subscriptions', 'notification_deliveries']) {
        try {
          await db.deleteFrom(table).where('user_id', 'in', users).execute()
        }
        catch {
          // A table this instance does not have.
        }
      }
      await db.deleteFrom('users').where('id', 'in', users).execute()
    }
  }
  catch (error) {
    console.warn(`[issue-powers] cleanup: ${error instanceof Error ? error.message : String(error)}`)
  }
}, 60_000)

describe('opening an issue', () => {
  test('a reader cannot label it or file it under a milestone', async () => {
    if (!available)
      return

    const answer = await open(created.readerToken, { title: 'A report', labels: ['security'], milestone_id: created.milestoneId })

    expect(answer.status).toBe(201)
    expect(answer.body.labels).toEqual([])

    const row = await issueRow(Number(answer.body.number))
    expect(row.milestone_id).toBeNull()
  })

  test('somebody who may triage still can', async () => {
    if (!available)
      return

    const answer = await open(created.ownerToken, { title: 'Triaged', labels: ['security'], milestone_id: created.milestoneId })

    expect(answer.status).toBe(201)
    expect(answer.body.labels).toEqual(['security'])
    expect(Number((await issueRow(Number(answer.body.number))).milestone_id)).toBe(created.milestoneId)
  })

  test('a title is stored as one line', async () => {
    if (!available)
      return

    const answer = await open(created.readerToken, { title: 'Broken\r\nBcc: everybody@example.com' })

    expect(answer.status).toBe(201)
    expect((await issueRow(Number(answer.body.number))).title).toBe('Broken Bcc: everybody@example.com')

    const edited = await call('PUT', '/repos/issues', created.readerToken, {
      owner: created.handle,
      repo: created.name,
      number: Number(answer.body.number),
      title: 'Still\nbroken',
    })

    expect(edited.status).toBe(200)
    expect((await issueRow(Number(answer.body.number))).title).toBe('Still broken')
  })
})

describe('reopening', () => {
  test('the author cannot reopen what a maintainer closed', async () => {
    if (!available)
      return

    const { body } = await open(created.readerToken, { title: 'Closed on me' })
    expect((await setState(created.ownerToken, body.number, 'close')).status).toBe(200)

    const answer = await setState(created.readerToken, body.number, 'reopen')

    expect(answer.status).toBe(403)
    expect((await issueRow(body.number)).state).toBe('closed')
  })

  test('but can reopen what they closed themselves', async () => {
    if (!available)
      return

    const { body } = await open(created.readerToken, { title: 'Changed my mind' })
    expect((await setState(created.readerToken, body.number, 'close')).status).toBe(200)
    expect((await setState(created.readerToken, body.number, 'reopen')).status).toBe(200)
    expect((await issueRow(body.number)).state).toBe('open')
  })
})

describe('bulk triage', () => {
  test('closing records the close on each timeline and tells each thread', async () => {
    if (!available)
      return

    const first = (await open(created.readerToken, { title: 'Bulk one' })).body
    const second = (await open(created.readerToken, { title: 'Bulk two' })).body

    const answer = await bulk({ operation: 'close' }, [first.number, second.number])

    expect(answer.body).toMatchObject({ operation: 'close' })
    expect(answer.status).toBe(200)
    expect(await timeline(first.id)).toContain('closed')
    expect(await timeline(second.id)).toContain('closed')

    // The reader opened both, so is subscribed as the author and is told.
    // The inbox row is written by a listener, so it is waited for.
    const told = async (): Promise<number[]> => {
      const rows: any[] = await db.selectFrom('notifications').select(['data']).where('user_id', '=', created.readerId).where('type', '=', 'issue:closed').execute()
      return rows.map(row => Number(JSON.parse(String(row.data)).number)).filter(number => number === first.number || number === second.number)
    }

    let numbers: number[] = []
    for (let attempt = 0; attempt < 30 && numbers.length < 2; attempt++) {
      numbers = await told()
      if (numbers.length < 2)
        await Bun.sleep(100)
    }

    expect(numbers.sort()).toEqual([first.number, second.number].sort())
  })

  test('labelling and filing under a milestone are on the timeline too', async () => {
    if (!available)
      return

    const issue = (await open(created.readerToken, { title: 'Bulk label' })).body
    expect((await bulk({ operation: 'label', label: 'security' }, [issue.number])).status).toBe(200)
    expect((await bulk({ operation: 'milestone', milestone_id: created.milestoneId }, [issue.number])).status).toBe(200)

    const kinds = await timeline(issue.id)
    expect(kinds).toContain('labeled')
    expect(kinds).toContain('milestoned')
  })
})

describe('package names', () => {
  test('a name this repository already claimed stays publishable after the scope changes', async () => {
    if (!available)
      return

    const { mayPublishName } = await import('../../app/Actions/Registry/pantry')
    const inherited = `@${unique('old')}/tool`
    await db.insertInto('registry_packages').values({ repository_id: created.repositoryId, name: inherited }).execute()

    expect(await mayPublishName(created.repositoryId, created.handle, inherited)).toBe(true)
    expect(await mayPublishName(created.repositoryId, created.handle, `@${created.handle}/fresh`)).toBe(true)
    // Somebody else's scope, unclaimed, is still refused.
    expect(await mayPublishName(created.repositoryId, created.handle, `@${unique('else')}/tool`)).toBe(false)
    // And a name another repository holds is not this one's.
    expect(await mayPublishName(created.repositoryId + 1_000_000, created.handle, inherited)).toBe(false)

    const source = await Bun.file(new URL('../../app/Actions/Registry/PublishPackageAction.ts', import.meta.url)).text()
    expect(source).toContain('mayPublishName(')
  })
})

describe('a project board', () => {
  test('holds a pull request whose issues row was never written', async () => {
    if (!available)
      return

    const project: any = await db.insertInto('projects').values({ repository_id: created.repositoryId, title: 'Board', description: '', state: 'open', revision: 1 }).returning(['id']).executeTakeFirst()
    const column: any = await db.insertInto('project_columns').values({ repository_id: created.repositoryId, project_id: Number(project?.id), title: 'Backlog', position: 0 }).returning(['id']).executeTakeFirst()

    const number = 9000 + Math.floor(Math.random() * 900)
    await db.insertInto('pull_requests').values({
      repository_id: created.repositoryId,
      number,
      title: 'A change',
      body: '',
      author_id: created.ownerId,
      state: 'open',
      head_branch: 'feature',
      head_sha: 'a'.repeat(40),
      base_branch: 'main',
      base_sha: 'b'.repeat(40),
    }).execute()

    const answer = await call('POST', `/repos/${created.handle}/${created.name}/projects/${Number(project?.id)}/items`, created.ownerToken, {
      number,
      column_id: Number(column?.id),
    })

    expect(answer.status).toBe(201)
    expect((await issueRow(number)).is_pull_request).toBeTruthy()
  })
})
