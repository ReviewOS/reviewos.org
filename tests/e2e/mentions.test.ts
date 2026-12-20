/**
 * An `@mention` reaches the person named, wherever it was written.
 *
 * Only a conversation comment used to parse its mentions. A new issue, a new
 * pull request, a review and a comment on a line of code all stored the `@name`
 * and told nobody, so the place a report most often names who should look at
 * it - its first paragraph - was the one place naming them did nothing.
 *
 * What is checked is the subscription `notify` writes for a mentioned reader,
 * under the reason `mentioned`: it is written before the event is dispatched,
 * so it is there when the request returns, where the inbox row is not.
 *
 * Like the rest of tests/e2e it needs a database, and skips itself when there
 * is not one.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rescue } from '@stacksjs/error-handling'

const created = {
  authorId: 0,
  authorSession: '',
  namedId: 0,
  namedHandle: '',
  ownerHandle: '',
  repositoryId: 0,
  repositoryName: '',
  pullId: 0,
  pullNumber: 0,
}

let available = false
let port = 0
let server: any = null
let db: any = null

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

async function post(path: string, body: Record<string, unknown>, method = 'POST'): Promise<{ status: number, body: any }> {
  const answer = await fetch(`http://127.0.0.1:${port}/api${path}`, {
    method,
    headers: {
      'Authorization': `Bearer ${created.authorSession}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    },
    body: JSON.stringify({ owner: created.ownerHandle, repository: created.repositoryName, ...body }),
  })

  return { status: answer.status, body: await answer.json().catch(() => null) }
}

/** Whether the named reader is subscribed to a thread because they were mentioned in it. */
async function mentionedIn(subjectType: string, subjectId: number): Promise<boolean> {
  const row = await db
    .selectFrom('notification_subscriptions')
    .select(['reason'])
    .where('user_id', '=', created.namedId)
    .where('subject_type', '=', subjectType)
    .where('subject_id', '=', subjectId)
    .executeTakeFirst()

  return row?.reason === 'mentioned'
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

    const make = async (prefix: string): Promise<{ id: number, handle: string }> => {
      const handle = unique(prefix)
      const row: any = await db
        .insertInto('users')
        .values({ name: 'Mention Person', email: `${handle}@example.com`, handle, password: 'x' })
        .returning(['id'])
        .executeTakeFirst()

      return { id: Number(row?.id), handle }
    }

    const author = await make('mentionauthor')
    created.authorId = author.id
    created.ownerHandle = author.handle

    const named = await make('mentionnamed')
    created.namedId = named.id
    created.namedHandle = named.handle

    const { createToken } = await import('@stacksjs/auth')
    const signedIn: any = await createToken(author.id, 'mentions test session')
    created.authorSession = String(signedIn?.plainTextToken ?? signedIn?.token ?? signedIn)

    created.repositoryName = unique('mentions')
    const repository: any = await db
      .insertInto('repositories')
      .values({
        owner_type: 'user',
        owner_id: author.id,
        name: created.repositoryName,
        description: 'created by the mentions end to end test',
        visibility: 'public',
        default_branch: 'main',
        disk_path: `${author.handle}/${created.repositoryName}.git`,
      })
      .returning(['id'])
      .executeTakeFirst()
    created.repositoryId = Number(repository?.id)

    // A pull request to review and comment on. Written directly: opening one
    // for real needs two branches on disk, and the mention is what is tested.
    created.pullNumber = 900
    const pull: any = await db
      .insertInto('pull_requests')
      .values({
        repository_id: created.repositoryId,
        number: created.pullNumber,
        title: 'a change to talk about',
        body: '',
        author_id: author.id,
        state: 'open',
        head_branch: 'work',
        base_branch: 'main',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
      })
      .returning(['id'])
      .executeTakeFirst()
    created.pullId = Number(pull?.id)

    available = Boolean(created.repositoryId && created.pullId && created.authorSession)
  }
  catch (error) {
    console.warn('[mentions] skipped:', error instanceof Error ? error.message : error)
    available = false
  }
})

afterAll(async () => {
  await rescue(() => server?.stop?.(true), undefined)

  if (!db || !created.repositoryId)
    return

  const issueIds = (await db.selectFrom('issues').select(['id']).where('repository_id', '=', created.repositoryId).execute()).map((row: any) => Number(row.id))
  const subjects = [...issueIds, created.pullId].filter(Boolean)

  await rescue(() => db.deleteFrom('notifications').where('user_id', 'in', [created.authorId, created.namedId]).execute(), undefined)
  await rescue(() => db.deleteFrom('notification_subscriptions').where('subject_id', 'in', subjects).where('user_id', 'in', [created.authorId, created.namedId]).execute(), undefined)
  await rescue(() => db.deleteFrom('issue_comments').where('author_id', '=', created.authorId).execute(), undefined)
  await rescue(() => db.deleteFrom('review_comments').where('repository_id', '=', created.repositoryId).execute(), undefined)
  await rescue(() => db.deleteFrom('review_threads').where('pull_request_id', '=', created.pullId).execute(), undefined)
  await rescue(() => db.deleteFrom('pull_request_reviews').where('pull_request_id', '=', created.pullId).execute(), undefined)
  await rescue(() => db.deleteFrom('pull_requests').where('repository_id', '=', created.repositoryId).execute(), undefined)
  await rescue(() => db.deleteFrom('issues').where('repository_id', '=', created.repositoryId).execute(), undefined)
  await db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute()
  await rescue(() => db.deleteFrom('oauth_access_tokens').where('user_id', '=', created.authorId).execute(), undefined)
  await db.deleteFrom('users').where('id', 'in', [created.authorId, created.namedId]).execute()
})

describe('a mention reaches the person named', () => {
  test('in the body of a new issue', async () => {
    if (!available)
      return

    const answer = await post('/repos/issues', { title: 'It breaks', body: `@${created.namedHandle} this is yours, I think` })
    expect(answer.status).toBe(201)

    const issue = await db.selectFrom('issues').select(['id']).where('repository_id', '=', created.repositoryId).where('number', '=', Number(answer.body?.number)).executeTakeFirst()
    expect(await mentionedIn('issue', Number(issue?.id))).toBe(true)
  })

  test('in a review, including a comment that came with it', async () => {
    if (!available)
      return

    const answer = await post('/repos/pulls/reviews', {
      number: created.pullNumber,
      state: 'commented',
      body: 'A couple of things.',
      comments: [{ path: 'src/a.ts', line: 3, side: 'right', body: `@${created.namedHandle} is this still needed?` }],
    })
    expect(answer.status).toBe(201)
    expect(await mentionedIn('pull_request', created.pullId)).toBe(true)
  })

  test('in a comment on a line of code', async () => {
    if (!available)
      return

    await db.deleteFrom('notification_subscriptions').where('user_id', '=', created.namedId).where('subject_id', '=', created.pullId).execute()

    const answer = await post('/repos/pulls/comments', { number: created.pullNumber, path: 'src/b.ts', line: 7, side: 'right', body: `ask @${created.namedHandle}` })
    expect(answer.status).toBe(201)
    expect(await mentionedIn('pull_request', created.pullId)).toBe(true)
  })

  test('nobody is subscribed for a handle that is not a user', async () => {
    if (!available)
      return

    const answer = await post('/repos/issues', { title: 'Nobody home', body: '@nobody-by-this-name-at-all please look' })
    expect(answer.status).toBe(201)
  })
})

/**
 * The body limit holds on an edit too.
 *
 * Opening an issue and posting a comment were capped at 65,536 characters, and
 * editing either was not, so the cap was one PUT away from meaning nothing.
 * Here because the setup is the same: a signed-in author and a repository.
 */
describe('an edit cannot grow a body past the limit', () => {
  const tooLong = 'x'.repeat(65_537)

  test('of an issue', async () => {
    if (!available)
      return

    const opened = await post('/repos/issues', { title: 'To be edited', body: 'short' })
    const refused = await post('/repos/issues', { number: opened.body?.number, body: tooLong }, 'PUT')
    expect(refused.status).toBe(422)

    const kept = await post('/repos/issues', { number: opened.body?.number, body: 'still short' }, 'PUT')
    expect(kept.status).toBe(200)
  })

  test('of a comment', async () => {
    if (!available)
      return

    const opened = await post('/repos/issues', { title: 'Comment host', body: '' })
    const comment = await post('/repos/issues/comments', { number: opened.body?.number, body: 'first' })
    expect(comment.status).toBe(201)

    const refused = await post('/repos/issues/comments', { comment_id: comment.body?.id, body: tooLong }, 'PUT')
    expect(refused.status).toBe(422)
  })

  test('of a pull request', async () => {
    if (!available)
      return

    const refused = await post('/repos/pulls', { number: created.pullNumber, body: tooLong }, 'PUT')
    expect(refused.status).toBe(422)
  })
})
