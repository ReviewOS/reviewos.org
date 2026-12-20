// Who is offered the task checkboxes on an issue.
//
// `ToggleTaskAction` lets the author tick their own post and anybody with
// `issue:edit-any` tick any of them. The page used to render the form for
// every reader of a public repository, signed out included, so a stranger's
// click was a 403 with a JSON body - a control the page offered and the server
// refused. The page and the action now share one rule, and this holds both
// directions: the author is still offered it, a stranger and a signed-out
// reader are not.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

const created = {
  authorId: 0,
  strangerId: 0,
  repositoryId: 0,
  issueId: 0,
  handle: '',
  name: '',
  authorToken: '',
  strangerToken: '',
}

let available = false
let port = 0
let server: any = null

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

async function issuePage(token?: string): Promise<string> {
  const answer = await fetch(`http://127.0.0.1:${port}/${created.handle}/${created.name}/issue/1`, {
    headers: { Accept: 'text/html', ...(token ? { Cookie: `auth-token=${token}` } : {}) },
  })

  return await answer.text()
}

const offersTasks = (html: string): boolean => html.includes('class="task-form"')

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    const { route } = await import('@stacksjs/router')

    await injectGlobalAutoImports()
    const db = (globalThis as any).db
    await db.selectFrom('users').select(['id']).limit(1).execute()

    await route.importRoutes()
    server = await route.serve({ port: 0, hostname: '127.0.0.1' })
    port = Number((server as any)?.port ?? (server as any)?.server?.port ?? 0)

    if (!port)
      throw new Error('the router did not report a port')

    const { createToken } = await import('@stacksjs/auth')

    const make = async (prefix: string) => {
      const handle = unique(prefix)
      const row: any = await db
        .insertInto('users')
        .values({ name: 'Task Person', email: `${handle}@example.com`, handle, password: 'x' })
        .returning(['id'])
        .executeTakeFirst()

      const id = Number(row?.id)
      const issued: any = await createToken(id, 'issue task forms test')

      return { id, handle, token: String(issued?.plainTextToken ?? issued?.token ?? issued) }
    }

    const author = await make('tfa')
    const stranger = await make('tfs')

    created.authorId = author.id
    created.handle = author.handle
    created.authorToken = author.token
    created.strangerId = stranger.id
    created.strangerToken = stranger.token
    created.name = unique('tasks')

    const repository: any = await db
      .insertInto('repositories')
      .values({
        owner_type: 'user',
        owner_id: author.id,
        name: created.name,
        description: 'Task forms',
        visibility: 'public',
        default_branch: 'main',
        disk_path: `x/${created.name}.git`,
      })
      .returning(['id'])
      .executeTakeFirst()

    created.repositoryId = Number(repository?.id)

    const issue: any = await db
      .insertInto('issues')
      .values({
        repository_id: created.repositoryId,
        number: 1,
        title: 'A checklist',
        body: '- [ ] first\n- [x] second\n',
        state: 'open',
        is_pull_request: false,
        author_id: author.id,
      })
      .returning(['id'])
      .executeTakeFirst()

    created.issueId = Number(issue?.id)
    available = true
  }
  catch (error) {
    console.warn(`[issue-task-forms] skipped: ${(error as Error).message}`)
  }
}, 60_000)

afterAll(async () => {
  const db = (globalThis as any).db

  try {
    if (db && created.issueId)
      await db.deleteFrom('issues').where('id', '=', created.issueId).execute()
    if (db && created.repositoryId)
      await db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute()

    const ids = [created.authorId, created.strangerId].filter(Boolean)
    if (db && ids.length > 0) {
      await db.deleteFrom('oauth_access_tokens').where('user_id', 'in', ids).execute()
      await db.deleteFrom('users').where('id', 'in', ids).execute()
    }
  }
  finally {
    await server?.stop?.(true)
  }
})

describe('task checkboxes on an issue', () => {
  test('are offered to the author', async () => {
    if (!available)
      return

    const html = await issuePage(created.authorToken)

    expect(html).toContain('A checklist')
    expect(offersTasks(html)).toBe(true)
  })

  test('are read-only for a stranger, who may comment but not tick', async () => {
    if (!available)
      return

    const html = await issuePage(created.strangerToken)

    expect(html).toContain('A checklist')
    expect(offersTasks(html)).toBe(false)
  })

  test('are read-only for a signed-out reader', async () => {
    if (!available)
      return

    const html = await issuePage()

    expect(html).toContain('A checklist')
    expect(offersTasks(html)).toBe(false)
  })
})
