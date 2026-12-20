// The repository pages that count: labels, milestones and tags.
//
// Each used to load every row it counted and add them up in the view - every
// `issue_labels` row, every issue on every milestone, and a `git log` process
// per tag. They count in the database now, and the tags page asks git once.
// stx renders a page whose server script threw with every variable undefined,
// so a mistake in any of those rewrites reads as an empty page rather than an
// error; these assert the numbers, not just that something rendered.
//
// Like the rest of tests/e2e it needs a database, and skips itself loudly when
// there is not one.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { removeRepositoryDirectory, removeRepositoryOwnerDirectory } from '../helpers/repositoryDirectory'

const created = {
  userId: 0,
  handle: '',
  name: '',
  diskPath: '',
  temp: '',
  repositoryId: 0,
  milestoneId: 0,
  labelIds: [] as number[],
}

let available = false
let port = 0
let server: any = null

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

async function git(cwd: string, date: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'E2E',
      GIT_AUTHOR_EMAIL: 'e2e@example.com',
      GIT_COMMITTER_NAME: 'E2E',
      GIT_COMMITTER_EMAIL: 'e2e@example.com',
      ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
    },
  })

  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])

  if (code !== 0)
    throw new Error(`git ${args.join(' ')} exited ${code}: ${stderr.trim()}`)

  return stdout.trim()
}

async function page(path: string): Promise<string> {
  const answer = await fetch(`http://127.0.0.1:${port}/${created.handle}/${created.name}/${path}`)

  return await answer.text()
}

beforeAll(async () => {
  created.temp = mkdtempSync(join(tmpdir(), 'reviewos-count-pages-'))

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

    const { repositoryPath } = await import('../../app/Actions/Git/storage')
    const { initBare } = await import('../../app/Actions/Git/git')

    created.handle = unique('cpo')
    const user: any = await db
      .insertInto('users')
      .values({ name: 'Count Pages', email: `${created.handle}@example.com`, handle: created.handle, password: 'x' })
      .returning(['id'])
      .executeTakeFirst()
    created.userId = Number(user?.id)

    created.name = unique('repo')
    const resolvedPath = repositoryPath(created.handle, created.name)
    created.diskPath = resolvedPath.path!

    const repository: any = await db
      .insertInto('repositories')
      .values({
        owner_type: 'user',
        owner_id: created.userId,
        name: created.name,
        description: 'created by the count pages end to end test',
        visibility: 'public',
        default_branch: 'main',
        disk_path: resolvedPath.relative!,
      })
      .returning(['id'])
      .executeTakeFirst()
    created.repositoryId = Number(repository?.id)

    // Two tags: a lightweight one on the first commit, an annotated one on the
    // second, so the page has to read the annotated tag through to its commit.
    mkdirSync(resolve(created.diskPath, '..'), { recursive: true })
    await initBare(created.diskPath, 'main')

    const work = join(created.temp, 'seed')
    mkdirSync(work)
    await git(work, '', 'init', '--initial-branch=main')
    writeFileSync(join(work, 'a.txt'), 'a\n')
    await git(work, '', 'add', '.')
    await git(work, '2026-01-01T00:00:00Z', 'commit', '-m', 'the-first-commit-subject')
    await git(work, '', 'tag', 'v1.0.0')
    writeFileSync(join(work, 'a.txt'), 'b\n')
    await git(work, '2026-02-01T00:00:00Z', 'commit', '-am', 'the-second-commit-subject')
    await git(work, '2026-02-02T00:00:00Z', 'tag', '-a', 'v2.0.0', '-m', 'the-tag-message')
    await git(work, '', 'push', created.diskPath, 'main', '--tags')

    const milestone: any = await db
      .insertInto('milestones')
      .values({ repository_id: created.repositoryId, title: 'Launch', state: 'open' })
      .returning(['id'])
      .executeTakeFirst()
    created.milestoneId = Number(milestone?.id)

    // Four issues on the milestone, one closed: 25 per cent complete.
    const issueIds: number[] = []
    for (let number = 1; number <= 4; number++) {
      const row: any = await db
        .insertInto('issues')
        .values({
          repository_id: created.repositoryId,
          number,
          title: `Issue ${number}`,
          body: '',
          author_id: created.userId,
          state: number === 1 ? 'closed' : 'open',
          milestone_id: created.milestoneId,
          is_pull_request: false,
        })
        .returning(['id'])
        .executeTakeFirst()
      issueIds.push(Number(row?.id))
    }

    for (const name of ['three-uses', 'one-use']) {
      const row: any = await db
        .insertInto('repository_labels')
        .values({ repository_id: created.repositoryId, name, color: 'd73a4a' })
        .returning(['id'])
        .executeTakeFirst()
      created.labelIds.push(Number(row?.id))
    }

    for (const issueId of issueIds.slice(0, 3))
      await db.insertInto('issue_labels').values({ issue_id: issueId, label_id: created.labelIds[0], repository_id: created.repositoryId }).execute()

    await db.insertInto('issue_labels').values({ issue_id: issueIds[3], label_id: created.labelIds[1], repository_id: created.repositoryId }).execute()

    available = true
  }
  catch (error) {
    console.warn(`[e2e] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 120_000)

afterAll(async () => {
  try {
    const db = (globalThis as any).db

    if (created.labelIds.length)
      await db.deleteFrom('issue_labels').where('label_id', 'in', created.labelIds).execute()

    if (created.repositoryId) {
      await db.deleteFrom('repository_labels').where('repository_id', '=', created.repositoryId).execute()
      await db.deleteFrom('issues').where('repository_id', '=', created.repositoryId).execute()
      await db.deleteFrom('milestones').where('repository_id', '=', created.repositoryId).execute()
      await db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute()
    }

    if (created.userId)
      await db.deleteFrom('users').where('id', '=', created.userId).execute()
  }
  catch { /* the files still go, below */ }

  if (created.diskPath) {
    removeRepositoryDirectory(created.diskPath)

    try {
      removeRepositoryOwnerDirectory(created.diskPath)
    }
    catch { /* somebody else's repository lives there too */ }
  }

  // Only the directory this file made, by the name mkdtemp gave it.
  if (created.temp.includes('reviewos-count-pages-'))
    rmSync(created.temp, { recursive: true, force: true })

  try {
    server?.stop?.(true)
  }
  catch { /* already down */ }
})

describe('the labels page', () => {
  test('counts each label\'s issues in the database', async () => {
    if (!available)
      return

    const html = await page('labels')

    expect(html).toContain('three-uses')
    expect(html).toMatch(/3\s+issues/)
    expect(html).toMatch(/1\s+issue\b/)
  })
})

describe('the milestones page', () => {
  test('counts open and closed issues in the database', async () => {
    if (!available)
      return

    const html = await page('milestones')

    expect(html).toContain('Launch')
    expect(html).toContain('25% complete')
    expect(html).toMatch(/3 open/)
    expect(html).toMatch(/1 closed/)
  })
})

describe('the tags page', () => {
  test('lists every tag newest first, each with the commit it points at', async () => {
    if (!available)
      return

    const html = await page('tags')

    expect(html).toContain('2 tags, newest first.')
    expect(html.indexOf('v2.0.0')).toBeGreaterThan(-1)
    expect(html.indexOf('v2.0.0')).toBeLessThan(html.indexOf('v1.0.0'))
    // The annotated tag shows its commit's subject, not the tag message.
    expect(html).toContain('the-second-commit-subject')
    expect(html).toContain('the-first-commit-subject')
    expect(html).not.toContain('the-tag-message')
  })
})
