/**
 * Defects an audit of the views found, each pinned through the real routes.
 *
 * Every one of these failed silently: a page that rendered, under a 200 or a
 * 404, with something on it that was wrong - a private repository's labels for
 * a stranger, an approval counted that the merge would not count, a merge
 * strategy offered that the repository refuses, a link that dropped its own
 * filter, a duration that read "2m 30s" for ninety seconds. None of them is
 * visible to a test that only asks whether the page answered.
 *
 * Like the rest of tests/e2e it needs a database, and skips itself when there
 * is not one.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { rescue } from '@stacksjs/error-handling'
import { dbTimestamp } from '../../app/Actions/Support/sql'
import { removeRepositoryDirectory, removeRepositoryOwnerDirectory } from '../helpers/repositoryDirectory'

const created = {
  ownerId: 0,
  strangerId: 0,
  handle: '',
  ownerToken: '',
  strangerToken: '',
  orgId: 0,
  orgHandle: '',
  orgRepoId: 0,
  orgRepoName: '',
  privateId: 0,
  privateName: '',
  privateDisk: '',
  publicId: 0,
  publicName: '',
  publicDisk: '',
  temp: '',
  headSha: '',
  baseSha: '',
  pullId: 0,
  pullIssueRowId: 0,
  issueTwoId: 0,
  milestoneId: 0,
  workflowId: 0,
  versionId: 0,
}

let available = false
let db: any = null
let port = 0
let server: any = null

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

async function git(cwd: string, ...args: string[]): Promise<string> {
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

async function fetchPage(path: string, token?: string): Promise<{ status: number, html: string }> {
  const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers: { Accept: 'text/html', ...(token ? { Cookie: `auth-token=${token}` } : {}) },
  })

  return { status: answer.status, html: await answer.text() }
}

/** Markup with its tags removed, entities decoded and whitespace collapsed. */
function text(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#39;/g, '\'')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
}

/** Every href on the page, decoded from the markup. */
function hrefs(html: string): string[] {
  return [...html.matchAll(/href="([^"]*)"/g)].map(match => String(match[1]).replace(/&amp;/g, '&'))
}

beforeAll(async () => {
  created.temp = mkdtempSync(join(tmpdir(), 'reviewos-view-audit-'))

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

    const person = async (prefix: string) => {
      const handle = unique(prefix)
      const row: any = await db.insertInto('users')
        .values({ name: 'Audit Person', email: `${handle}@example.com`, handle, password: 'x' })
        .returning(['id']).executeTakeFirst()
      const id = Number(row?.id)
      const issued: any = await createToken(id, 'view audit test')
      return { id, handle, token: String(issued?.plainTextToken ?? issued?.token ?? issued) }
    }

    const owner = await person('vao')
    const stranger = await person('vas')
    created.ownerId = owner.id
    created.handle = owner.handle
    created.ownerToken = owner.token
    created.strangerId = stranger.id
    created.strangerToken = stranger.token

    const repository = async (name: string, visibility: string, extra: Record<string, unknown> = {}) => {
      const resolved = repositoryPath(created.handle, name)
      const row: any = await db.insertInto('repositories').values({
        owner_type: 'user',
        owner_id: created.ownerId,
        name,
        visibility,
        default_branch: 'main',
        disk_path: resolved.relative!,
        ...extra,
      }).returning(['id']).executeTakeFirst()
      mkdirSync(resolve(resolved.path!, '..'), { recursive: true })
      await initBare(resolved.path!, 'main')
      return { id: Number(row?.id), disk: resolved.path! }
    }

    created.privateName = unique('sec')
    created.publicName = unique('pub')
    const privateRepo = await repository(created.privateName, 'private')
    created.privateId = privateRepo.id
    created.privateDisk = privateRepo.disk

    // Merge commits disallowed, squash preferred: the strategies the page must offer.
    const publicRepo = await repository(created.publicName, 'public', {
      allow_merge_commit: false,
      allow_squash_merge: true,
      allow_rebase_merge: true,
      default_merge_strategy: 'squash',
    })
    created.publicId = publicRepo.id
    created.publicDisk = publicRepo.disk

    // The private repository carries an issue template.
    const secretWork = join(created.temp, 'secret')
    mkdirSync(join(secretWork, '.github', 'ISSUE_TEMPLATE'), { recursive: true })
    await git(secretWork, 'init', '--initial-branch=main')
    writeFileSync(join(secretWork, '.github', 'ISSUE_TEMPLATE', 'bug.md'), '---\nname: Secret template zq\nabout: Only for the owner\n---\n\nBody of the secret template\n')
    await git(secretWork, 'add', '.')
    await git(secretWork, 'commit', '-m', 'templates')
    await git(secretWork, 'push', created.privateDisk, 'main')

    // The public repository: fifty-two commits on main, and a branch for one
    // pull request.
    const work = join(created.temp, 'public')
    mkdirSync(work)
    await git(work, 'init', '--initial-branch=main')
    writeFileSync(join(work, 'app.ts'), 'export const keep = 1\n')
    await git(work, 'add', '.')
    await git(work, 'commit', '-m', 'commit number 0')
    for (let index = 1; index < 52; index++)
      await git(work, 'commit', '--allow-empty', '-m', `commit number ${index}`)
    created.baseSha = await git(work, 'rev-parse', 'HEAD')
    await git(work, 'push', created.publicDisk, 'main')
    await git(work, 'checkout', '-b', 'change')
    writeFileSync(join(work, 'app.ts'), 'export const keep = 1\nexport const secondLineZq = 2\n')
    await git(work, 'add', '.')
    await git(work, 'commit', '-m', 'the change')
    created.headSha = await git(work, 'rev-parse', 'HEAD')
    await git(work, 'push', created.publicDisk, 'change')

    // Labels and a milestone on both repositories.
    const label = async (repositoryId: number, name: string) => Number((await db.insertInto('repository_labels')
      .values({ repository_id: repositoryId, name, color: 'd73a4a', description: '' })
      .returning(['id']).executeTakeFirst())?.id)
    const milestone = async (repositoryId: number, title: string) => Number((await db.insertInto('milestones')
      .values({ repository_id: repositoryId, title, state: 'open' })
      .returning(['id']).executeTakeFirst())?.id)

    await label(created.privateId, 'secret-label-zq')
    await milestone(created.privateId, 'secret-milestone-zq')

    const plusLabel = await label(created.publicId, 'c++')
    await label(created.publicId, 'plain')
    created.milestoneId = await milestone(created.publicId, 'first-milestone')

    const issue = async (number: number, title: string, isPull: boolean, labelled: boolean) => {
      const row: any = await db.insertInto('issues').values({
        repository_id: created.publicId,
        number,
        title,
        body: '',
        author_id: created.ownerId,
        state: 'open',
        is_pull_request: isPull,
        milestone_id: labelled ? created.milestoneId : null,
      }).returning(['id']).executeTakeFirst()
      const id = Number(row?.id)
      if (labelled)
        await db.insertInto('issue_labels').values({ issue_id: id, label_id: plusLabel }).execute()
      return id
    }

    // Number one is the pull request's row in the shared sequence; it carries
    // the label and the milestone too, and must not be counted as an issue.
    created.pullIssueRowId = await issue(1, 'Pull request row zq', true, true)
    created.issueTwoId = await issue(2, 'Labelled one zq', false, true)
    await issue(3, 'Labelled two zq', false, true)
    await issue(4, 'Unlabelled zq', false, false)

    const pull: any = await db.insertInto('pull_requests').values({
      repository_id: created.publicId,
      number: 1,
      title: 'Strategies fixture',
      body: '',
      author_id: created.ownerId,
      state: 'open',
      head_branch: 'change',
      head_sha: created.headSha,
      base_branch: 'main',
      base_sha: created.baseSha,
      draft: false,
      additions: 1,
      deletions: 0,
      changed_files: 1,
    }).returning(['id']).executeTakeFirst()
    created.pullId = Number(pull?.id)

    await db.insertInto('protected_branches').values({
      repository_id: created.publicId,
      pattern: 'main',
      required_approvals: 1,
      required_checks: JSON.stringify([]),
    }).execute()

    // An approval from somebody who can read and nothing more: a review, not a vote.
    await db.insertInto('pull_request_reviews').values({
      pull_request_id: created.pullId,
      reviewer_id: created.strangerId,
      state: 'approved',
      commit_sha: created.headSha,
      body: '',
      submitted_at: dbTimestamp(),
    }).execute()

    // Releases: a published one whose tag and asset need encoding, and a draft.
    const release = async (tag: string, status: string, asset: string) => {
      const row: any = await db.insertInto('releases').values({
        repository_id: created.publicId,
        user_id: created.ownerId,
        tag_name: tag,
        version: tag,
        name: `Release ${tag}`,
        notes: '',
        status,
        external_id: '',
        published_at: status === 'published' ? dbTimestamp() : null,
      }).returning(['id']).executeTakeFirst()
      await db.insertInto('release_assets').values({
        release_id: Number(row?.id),
        name: asset,
        storage_path: `test/${unique('asset')}`,
        content_type: 'application/zip',
        size_bytes: 10,
        checksum: 'x',
      }).execute()
    }
    await release('v1.2.0+build.5', 'published', 'app & tools.zip')
    await release('v2.0.0-draft', 'draft', 'draft-asset-zq.zip')

    // Fifty-one runs, one more than a page.
    const workflow: any = await db.insertInto('workflows').values({
      owner_type: 'user',
      owner_id: created.ownerId,
      repository_id: created.publicId,
      path: '.github/workflows/ci.yml',
      name: 'CI',
      state: 'active',
    }).returning(['id']).executeTakeFirst()
    created.workflowId = Number(workflow?.id)
    const version: any = await db.insertInto('workflow_versions').values({
      workflow_id: created.workflowId,
      source_sha: 'a'.repeat(40),
      source_path: '.github/workflows/ci.yml',
      content_digest: unique('digest'),
      on_push: true,
    }).returning(['id']).executeTakeFirst()
    created.versionId = Number(version?.id)
    for (let number = 1; number <= 51; number++) {
      await db.insertInto('workflow_runs').values({
        workflow_version_id: created.versionId,
        repository_id: created.publicId,
        number,
        state: 'succeeded',
        event: 'push',
        event_ref: 'refs/heads/main',
        head_sha: 'b'.repeat(40),
        definition_sha: 'b'.repeat(40),
        trusted: true,
        created_at: dbTimestamp(new Date(Date.UTC(2026, 0, 1, 0, number))),
      }).execute()
    }

    // One test that took ninety seconds.
    const { ingestTestRun } = await import('../../app/Actions/Tests/ingest')
    await ingestTestRun({
      repositoryId: created.publicId,
      suite: 'unit',
      headSha: 'a'.repeat(40),
      source: 'json',
      key: 'audit-run',
      branch: 'main',
      executions: [{ scope: 'src/slow.ts', name: 'takes ninety seconds', result: 'passed', durationMs: 90_000 }],
    } as any)

    // An organization the owner administers, with a private repository.
    created.orgHandle = unique('vaorg')
    const org: any = await db.insertInto('organizations')
      .values({ handle: created.orgHandle, name: 'Audit Org', description: 'An organization for the audit test' })
      .returning(['id']).executeTakeFirst()
    created.orgId = Number(org?.id)
    await db.insertInto('org_members').values({
      organization_id: created.orgId,
      user_id: created.ownerId,
      role: 'owner',
      joined_at: dbTimestamp(),
      is_public: true,
    }).execute()
    created.orgRepoName = unique('orgsecret')
    const orgRepo: any = await db.insertInto('repositories').values({
      owner_type: 'organization',
      owner_id: created.orgId,
      name: created.orgRepoName,
      visibility: 'private',
      default_branch: 'main',
      disk_path: `${created.orgHandle}/${created.orgRepoName}.git`,
    }).returning(['id']).executeTakeFirst()
    created.orgRepoId = Number(orgRepo?.id)

    // An issue the owner opened in a repository that was public then and is
    // private now.
    await db.insertInto('activity_events').values({
      actor_id: created.ownerId,
      verb: 'opened_issue',
      subject_type: 'issue',
      subject_id: 1,
      repository_id: created.privateId,
      is_public: true,
      detail: JSON.stringify({ repository: `${created.handle}/${created.privateName}`, number: 1, title: 'Went private' }),
    }).execute()

    // Two mutes, by internal id, as the mute action stores them.
    await db.insertInto('notification_mutes').values([
      { user_id: created.ownerId, subject_type: 'pull_request', subject_id: created.pullId, expires_at: null },
      { user_id: created.ownerId, subject_type: 'issue', subject_id: created.issueTwoId, expires_at: null },
    ]).execute()

    available = true
  }
  catch (error) {
    console.warn(`[view-audit] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 240_000)

afterAll(async () => {
  try { server?.stop?.(true) }
  catch { /* already down */ }

  if (db) {
    const repositories = [created.privateId, created.publicId, created.orgRepoId].filter(Boolean)
    const users = [created.ownerId, created.strangerId].filter(Boolean)

    await rescue(() => db.deleteFrom('notification_mutes').where('user_id', 'in', users).execute(), undefined)
    await rescue(() => db.deleteFrom('activity_events').where('actor_id', 'in', users).execute(), undefined)
    await rescue(() => db.deleteFrom('pull_request_reviews').where('pull_request_id', '=', created.pullId).execute(), undefined)
    await rescue(() => db.deleteFrom('pull_requests').where('repository_id', 'in', repositories).execute(), undefined)
    const issueIds: number[] = await rescue(async () => (await db.selectFrom('issues').select(['id']).where('repository_id', 'in', repositories).execute()).map((row: any) => Number(row.id)), [])
    if (issueIds.length > 0)
      await rescue(() => db.deleteFrom('issue_labels').where('issue_id', 'in', issueIds).execute(), undefined)
    await rescue(() => db.deleteFrom('issues').where('repository_id', 'in', repositories).execute(), undefined)
    await rescue(() => db.deleteFrom('repository_labels').where('repository_id', 'in', repositories).execute(), undefined)
    await rescue(() => db.deleteFrom('milestones').where('repository_id', 'in', repositories).execute(), undefined)
    const releaseIds: number[] = await rescue(async () => (await db.selectFrom('releases').select(['id']).where('repository_id', 'in', repositories).execute()).map((row: any) => Number(row.id)), [])
    if (releaseIds.length > 0)
      await rescue(() => db.deleteFrom('release_assets').where('release_id', 'in', releaseIds).execute(), undefined)
    await rescue(() => db.deleteFrom('releases').where('repository_id', 'in', repositories).execute(), undefined)
    await rescue(() => db.deleteFrom('workflow_runs').where('repository_id', 'in', repositories).execute(), undefined)
    await rescue(() => db.deleteFrom('workflow_versions').where('id', '=', created.versionId).execute(), undefined)
    await rescue(() => db.deleteFrom('workflows').where('id', '=', created.workflowId).execute(), undefined)
    await rescue(() => db.deleteFrom('protected_branches').where('repository_id', 'in', repositories).execute(), undefined)
    await rescue(() => db.deleteFrom('test_suites').where('repository_id', 'in', repositories).execute(), undefined)
    await rescue(() => db.deleteFrom('repositories').where('id', 'in', repositories).execute(), undefined)
    await rescue(() => db.deleteFrom('org_members').where('organization_id', '=', created.orgId).execute(), undefined)
    await rescue(() => db.deleteFrom('organizations').where('id', '=', created.orgId).execute(), undefined)
    await rescue(() => db.deleteFrom('users').where('id', 'in', users).execute(), undefined)
  }

  try { rmSync(created.temp, { recursive: true, force: true }) }
  catch { /* a temp directory */ }

  for (const disk of [created.privateDisk, created.publicDisk]) {
    try { if (disk) removeRepositoryDirectory(disk) }
    catch { /* a bare repository under storage */ }
  }

  try { if (created.publicDisk) removeRepositoryOwnerDirectory(created.publicDisk) }
  catch { /* the owner directory, once empty */ }
}, 60_000)

describe('labels, milestones and the new issue form on a private repository', () => {
  test('are not found for a signed-out visitor', async () => {
    if (!available)
      return

    for (const page of ['labels', 'milestones', 'issues/new']) {
      const { status, html } = await fetchPage(`/${created.handle}/${created.privateName}/${page}`)
      expect(status).toBe(404)
      expect(html).not.toContain('secret-label-zq')
      expect(html).not.toContain('secret-milestone-zq')
      expect(html).not.toContain('Secret template zq')
    }
  })

  test('are there for the owner, templates read from the canonical path', async () => {
    if (!available)
      return

    const labels = await fetchPage(`/${created.handle}/${created.privateName}/labels`, created.ownerToken)
    expect(labels.status).toBe(200)
    expect(labels.html).toContain('secret-label-zq')
    expect(labels.html).toContain('Create label')

    // The URL's spelling of the name, with a trailing space: the row is found,
    // and the templates come from the row's path rather than the URL's.
    const form = await fetchPage(`/${created.handle}/${created.privateName}%20/issues/new`, created.ownerToken)
    expect(form.status).toBe(200)
    expect(form.html).toContain('Body of the secret template')
    // And says which template it came from, so the action can apply that
    // template's labels for a reporter who may not choose labels.
    expect(form.html).toMatch(/<input type="hidden" name="template" value="bug">/)
  })
})

describe('labels and milestones on a public repository', () => {
  test('offer their editing forms only to somebody who may use them', async () => {
    if (!available)
      return

    const labels = await fetchPage(`/${created.handle}/${created.publicName}/labels`, created.strangerToken)
    expect(labels.status).toBe(200)
    expect(labels.html).toContain('c++')
    expect(labels.html).not.toContain('Create label')
    expect(labels.html).not.toContain('name="operation" value="delete"')

    const milestones = await fetchPage(`/${created.handle}/${created.publicName}/milestones`, created.strangerToken)
    expect(milestones.html).toContain('first-milestone')
    expect(milestones.html).not.toContain('Create milestone')
    expect(milestones.html).not.toContain('name="operation" value="close"')
  })

  test('count issues, not pull requests, and link to a list that is narrowed', async () => {
    if (!available)
      return

    const labels = await fetchPage(`/${created.handle}/${created.publicName}/labels`)
    expect(text(labels.html)).toContain('2 issues')
    expect(hrefs(labels.html)).toContain(`/${created.handle}/${created.publicName}/issues?label=c%2B%2B`)

    const milestones = await fetchPage(`/${created.handle}/${created.publicName}/milestones`)
    expect(text(milestones.html)).toContain('2 open')
  })

  test('the issue list narrows to a label and to a milestone', async () => {
    if (!available)
      return

    const byLabel = text((await fetchPage(`/${created.handle}/${created.publicName}/issues?label=c%2B%2B`)).html)
    expect(byLabel).toContain('Labelled one zq')
    expect(byLabel).toContain('Labelled two zq')
    expect(byLabel).not.toContain('Unlabelled zq')

    const byMilestone = text((await fetchPage(`/${created.handle}/${created.publicName}/issues?milestone=${created.milestoneId}&state=open`)).html)
    expect(byMilestone).toContain('Labelled one zq')
    expect(byMilestone).not.toContain('Unlabelled zq')
  })
})

describe('the issue and pull request lists', () => {
  test('answer 404 for a repository that is missing or unreadable', async () => {
    if (!available)
      return

    expect((await fetchPage(`/${created.handle}/${unique('nothing')}/issues`)).status).toBe(404)
    expect((await fetchPage(`/${created.handle}/${created.privateName}/pulls`)).status).toBe(404)
  })
})

describe('a pull request', () => {
  test('offers only the strategies the repository allows, its preferred one first', async () => {
    if (!available)
      return

    const { html } = await fetchPage(`/${created.handle}/${created.publicName}/pull/1`, created.ownerToken)
    expect(html).not.toContain('<option value="merge">')
    expect(html).toContain('<option value="squash">')
    expect(html.indexOf('<option value="squash">')).toBeLessThan(html.indexOf('<option value="rebase">'))
  })

  test('counts approvals on the files screen as the conversation and the merge do', async () => {
    if (!available)
      return

    const conversation = text((await fetchPage(`/${created.handle}/${created.publicName}/pull/1`, created.ownerToken)).html)
    const files = text((await fetchPage(`/${created.handle}/${created.publicName}/pull/1/files`, created.ownerToken)).html)

    expect(conversation).toContain('0 of 1 required approvals')
    expect(files).toContain('0 of 1 required approvals')
  })

  test('reads its diff from the canonical path, not the URL spelling', async () => {
    if (!available)
      return

    const { html } = await fetchPage(`/${created.handle}/${created.publicName}%20/pull/1?tab=files`, created.ownerToken)
    expect(text(html)).toContain('secondLineZq')

    const compare = await fetchPage(`/${created.handle}/${created.publicName}%20/compare/main...change`)
    expect(compare.status).toBe(200)
    expect(text(compare.html)).toContain('secondLineZq')
  })
})

describe('pages that are read a page at a time', () => {
  test('the commit history links to older commits, and the older page has them', async () => {
    if (!available)
      return

    const first = await fetchPage(`/${created.handle}/${created.publicName}/commits/main`)
    expect(hrefs(first.html)).toContain(`/${created.handle}/${created.publicName}/commits/main?page=2`)
    expect(text(first.html)).not.toContain('commit number 0 ')

    const second = text((await fetchPage(`/${created.handle}/${created.publicName}/commits/main?page=2`)).html)
    expect(second).toContain('commit number 0')
    expect(second).not.toContain('commit number 51')
  })

  test('the run list links to older runs, and the older page has them', async () => {
    if (!available)
      return

    const first = await fetchPage(`/${created.handle}/${created.publicName}/runs`)
    expect(hrefs(first.html)).toContain(`/${created.handle}/${created.publicName}/runs?page=2`)

    const second = await fetchPage(`/${created.handle}/${created.publicName}/runs?page=2`)
    expect(hrefs(second.html)).toContain(`/${created.handle}/${created.publicName}/run/1`)
    expect(hrefs(second.html)).not.toContain(`/${created.handle}/${created.publicName}/run/51`)
  })
})

describe('releases', () => {
  test('link assets with the tag and name encoded, and drafts not at all', async () => {
    if (!available)
      return

    const { html } = await fetchPage(`/${created.handle}/${created.publicName}/releases`, created.ownerToken)
    const assetLinks = hrefs(html)
      .filter(href => href.startsWith('/api/repos/releases/assets?'))
      .map(href => new URL(href, 'http://reviewos.test').searchParams)

    expect(assetLinks.map(params => params.get('tag_name'))).toEqual(['v1.2.0+build.5'])
    expect(assetLinks.map(params => params.get('name'))).toEqual(['app & tools.zip'])
    expect(html).toContain('Release v2.0.0-draft')
    expect(html).not.toContain('draft-asset-zq.zip')
  })
})

describe('durations', () => {
  test('ninety seconds reads as a minute and a half', async () => {
    if (!available)
      return

    const words = text((await fetchPage(`/${created.handle}/${created.publicName}/tests`)).html)
    expect(words).toContain('1m 30s')
    expect(words).not.toContain('2m 30s')
  })
})

describe('an owner page', () => {
  test('shows an organization its own private repositories, and nobody else', async () => {
    if (!available)
      return

    expect((await fetchPage(`/${created.orgHandle}`, created.ownerToken)).html).toContain(created.orgRepoName)
    expect((await fetchPage(`/${created.orgHandle}`, created.strangerToken)).html).not.toContain(created.orgRepoName)
    expect((await fetchPage(`/${created.orgHandle}`)).html).not.toContain(created.orgRepoName)
  })

  test('and the API lists them the same way', async () => {
    if (!available)
      return

    const names = async (token?: string) => {
      const answer = await fetch(`http://127.0.0.1:${port}/api/owners?owner=${created.orgHandle}`, {
        headers: { Accept: 'application/json', ...(token ? { Cookie: `auth-token=${token}` } : {}) },
      })
      const body: any = await answer.json()
      return (body?.repositories?.rows ?? body?.repositories ?? []).map((row: any) => row.name)
    }

    expect(await names(created.ownerToken)).toContain(created.orgRepoName)
    expect(await names(created.strangerToken)).not.toContain(created.orgRepoName)
    expect(await names()).not.toContain(created.orgRepoName)
  })

  test('counts contributions in a repository that went private for its owner only', async () => {
    if (!available)
      return

    const issuesOpened = (html: string) => Number(/<strong>(\d+)<\/strong>\s*<span class="muted">issues opened/.exec(html)?.[1] ?? -1)

    expect(issuesOpened((await fetchPage(`/${created.handle}`, created.strangerToken)).html)).toBe(0)
    expect(issuesOpened((await fetchPage(`/${created.handle}`, created.ownerToken)).html)).toBe(1)
  })
})

describe('notification settings', () => {
  test('name each mute by what it is, not by an internal id', async () => {
    if (!available)
      return

    const words = text((await fetchPage('/settings/notifications', created.ownerToken)).html)
    expect(words).toContain(`${created.handle}/${created.publicName}#1`)
    expect(words).toContain(`${created.handle}/${created.publicName}#2`)
    expect(words).not.toContain(`A pull request #${created.pullId}`)
  })
})

describe('pages whose script changed and that no test above reads', () => {
  test('the insight screen still renders its numbers', async () => {
    if (!available)
      return

    const { status, html } = await fetchPage(`/${created.handle}/${created.publicName}/insight`, created.ownerToken)
    expect(status).toBe(200)
    // The fixture's runs are older than the window, so the empty state is the
    // answer - and it is the script's answer, not a blank region.
    expect(/By workflow|No runs in this window/.test(text(html))).toBe(true)
  })

  test('the search page still renders, with or without a search engine behind it', async () => {
    if (!available)
      return

    const { status, html } = await fetchPage('/search?q=anything&page=2')
    expect([200, 503]).toContain(status)
    expect(html).toContain('class="search-title"')
  })
})
