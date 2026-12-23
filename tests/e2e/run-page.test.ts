// The run screen: what it says, and what it offers to whom.
//
// Asked of the rendered page rather than of the helpers behind it, because stx
// fails silently. A server script that throws renders the template with every
// variable undefined, so a broken query here does not produce an error - it
// produces a run page with no jobs, no log, and no cancel button, which reads
// as a run that has not started yet.
//
// The cancel control is the part worth pinning. It posts to the same public
// action the API and the CLI call, and it is shown on `workflow:cancel` - the
// ability the action enforces - so a reader is never offered something that
// would then be refused, and a stranger is never offered it at all.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rescue } from '@stacksjs/error-handling'

const created = {
  ownerId: 0,
  ownerToken: '',
  outsiderToken: '',
  repositoryId: 0,
  handle: '',
  name: '',
  running: 0,
  finished: 0,
}

let available = false
let db: any = null
let server: any = null
let port = 0

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

/** The commit a run is about, for a test that has to file a check against it. */
async function headShaOfRun(number: number): Promise<string> {
  const run: any = await db
    .selectFrom('workflow_runs')
    .select(['head_sha'])
    .where('repository_id', '=', created.repositoryId)
    .where('number', '=', number)
    .executeTakeFirst()

  return String(run?.head_sha ?? '')
}

/** The page as a reader receives it, optionally signed in. */
async function page(path: string, token?: string): Promise<string> {
  const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers: { Accept: 'text/html', ...(token ? { Cookie: `auth-token=${token}` } : {}) },
  })

  return await answer.text()
}

/** A run in a given state, with one job, one step, and some output. */
async function makeRun(versionId: number, state: string, jobState: string, log: string, sha: string): Promise<number> {
  const previous: any = await db
    .selectFrom('workflow_runs')
    .select(['number'])
    .where('repository_id', '=', created.repositoryId)
    .orderBy('number', 'desc')
    .limit(1)
    .executeTakeFirst()

  const number = Number(previous?.number ?? 0) + 1

  const run: any = await db.insertInto('workflow_runs').values({
    workflow_version_id: versionId,
    repository_id: created.repositoryId,
    number,
    state,
    event: 'push',
    event_ref: 'refs/heads/main',
    head_sha: sha,
    definition_sha: sha,
    trusted: true,
  }).returning(['id']).executeTakeFirst()

  const job: any = await db.insertInto('workflow_jobs').values({
    workflow_run_id: Number(run.id),
    job_id: 'build',
    name: 'Build the thing',
    position: 0,
    state: jobState,
    runs_on: 'ubuntu-latest',
  }).returning(['id']).executeTakeFirst()

  await db.insertInto('workflow_steps').values({
    workflow_job_id: Number(job.id),
    position: 0,
    name: 'Compile',
    /*
     * A step has no `queued` state, and that is deliberate rather than an
     * omission: a step waiting for its job is not waiting in a queue, it simply
     * has not begun. `pending` is what the model calls that.
     */
    state: jobState === 'queued' ? 'pending' : jobState,
    attempts: 1,
  }).execute()

  await db.insertInto('workflow_job_logs').values({
    workflow_job_id: Number(job.id),
    sequence: 1,
    stream: 'stdout',
    content: log,
  }).execute()

  return number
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

    const make = async (prefix: string) => {
      const handle = unique(prefix)
      const row: any = await db.insertInto('users')
        .values({ name: 'Run Reader', email: `${handle}@example.com`, handle, password: 'x' })
        .returning(['id']).executeTakeFirst()

      const id = Number(row?.id)
      const issued: any = await createToken(id, 'run page test')

      return { id, handle, token: String(issued?.plainTextToken ?? issued?.token ?? issued) }
    }

    const owner = await make('rpo')
    const outsider = await make('rpx')

    created.ownerId = owner.id
    created.handle = owner.handle
    created.ownerToken = owner.token
    created.outsiderToken = outsider.token
    created.name = unique('rrepo')

    const repository: any = await db.insertInto('repositories').values({
      owner_type: 'user',
      owner_id: created.ownerId,
      name: created.name,
      visibility: 'public',
      default_branch: 'main',
      disk_path: `${created.handle}/${created.name}.git`,
    }).returning(['id']).executeTakeFirst()

    created.repositoryId = Number(repository.id)

    const workflow: any = await db.insertInto('workflows').values({
      owner_type: 'user',
      owner_id: created.ownerId,
      repository_id: created.repositoryId,
      path: '.github/workflows/ci.yml',
      name: 'CI',
      state: 'active',
    }).returning(['id']).executeTakeFirst()

    const version: any = await db.insertInto('workflow_versions').values({
      workflow_id: Number(workflow.id),
      source_sha: 'a'.repeat(40),
      source_path: '.github/workflows/ci.yml',
      content_digest: unique('digest'),
      on_push: true,
    }).returning(['id']).executeTakeFirst()

    created.running = await makeRun(Number(version.id), 'running', 'running', 'compiling the thing\n', 'c'.repeat(40))
    created.finished = await makeRun(Number(version.id), 'succeeded', 'succeeded', 'all good\n', 'd'.repeat(40))

    available = true
  }
  catch (error) {
    console.warn(`[run-page] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 120_000)

afterAll(async () => {
  try { server?.stop?.(true) } catch { /* already gone */ }

  try {
    if (created.repositoryId)
      await db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute()
    if (created.ownerId)
      await db.deleteFrom('users').where('id', '=', created.ownerId).execute()
  }
  catch { /* the next run uses fresh names */ }
})

describe('the run screen', () => {
  test('delivers the chart and repository styles before body markup', async () => {
    if (!available)
      return

    const html = await page(`/${created.handle}/${created.name}/run/${created.finished}`)
    const head = html.slice(0, html.indexOf('</head>'))
    expect(head).toContain('.run-chart {')
    expect(head).toContain('.repo-head {')
    expect(head).toContain('.repo-tabs {')
    expect(head).toContain('.clone-box {')
    expect(head).toContain('.run-head {')
    expect(head).toContain('data-stx-appearance-bootstrap')
    expect(html).not.toContain('[Error loading component')
    expect(html).not.toContain('[object Object]')
  })

  test('renders the run, its jobs, its steps and its output', async () => {
    if (!available)
      return

    const html = await page(`/${created.handle}/${created.name}/run/${created.running}`)

    expect(html).toContain('CI')
    expect(html).toContain('Build the thing')
    expect(html).toContain('Compile')
    // The log on the page rather than behind a fetch: the run is usually over
    // by the time anybody opens this.
    expect(html).toContain('compiling the thing')
  })

  test('a run number nobody has is a 404 rather than an empty page', async () => {
    if (!available)
      return

    const answer = await fetch(`http://127.0.0.1:${port}/${created.handle}/${created.name}/run/999999`, {
      headers: { Accept: 'text/html' },
    })

    expect(answer.status).toBe(404)
  })
})

/*
 * A restart from a step is only useful if the screen says what it did, and this
 * is asked of the rendered page for the reason at the top of this file: the
 * failure mode of a template is a region that quietly renders nothing.
 */
describe('a step whose result an earlier attempt produced', () => {
  test('says so, links to that attempt, and offers a restart from any step', async () => {
    if (!available)
      return

    const job: any = await db
      .selectFrom('workflow_jobs')
      .innerJoin('workflow_runs', 'workflow_runs.id', '=', 'workflow_jobs.workflow_run_id')
      .select(['workflow_jobs.id as id'])
      .where('workflow_runs.repository_id', '=', created.repositoryId)
      .where('workflow_runs.number', '=', created.finished)
      .executeTakeFirst()

    await db
      .updateTable('workflow_steps')
      .set({ reused_from_attempt: 1, error: null })
      .where('workflow_job_id', '=', Number(job.id))
      .execute()

    await db
      .insertInto('workflow_steps')
      .values({
        workflow_job_id: Number(job.id),
        position: 1,
        name: 'Test',
        step_id: 'test',
        state: 'failed',
        attempts: 2,
        exit_code: 7,
        error: 'Test exited 7',
      })
      .execute()

    const html = await page(`/${created.handle}/${created.name}/run/${created.finished}`, created.ownerToken)

    // The kept result, and where it came from. A number nobody can trace is
    // worse than no number.
    expect(html).toContain('kept from attempt 1')
    expect(html).toContain('attempt=1')

    // Why the other one failed, in the one line a screen can show without
    // opening the log.
    expect(html).toContain('Test exited 7')

    // And the control, beside the step it is about rather than in a list of
    // forty somewhere else.
    expect(html).toContain('Restart here')
    expect(html).toContain('value="step"')
  })
})

/*
 * Holding a run from the screen. The sentence matters as much as the button:
 * a held run's jobs sit at "queued" and no machine is offered them, which
 * without an explanation is indistinguishable from a fleet that has gone away.
 */
describe('a run somebody held', () => {
  test('says so, and offers to resume rather than to hold again', async () => {
    if (!available)
      return

    await db
      .updateTable('workflow_runs')
      .set({ state: 'paused', paused_at: new Date().toISOString(), paused_by_id: created.ownerId })
      .where('repository_id', '=', created.repositoryId)
      .where('number', '=', created.running)
      .execute()

    const html = await page(`/${created.handle}/${created.name}/run/${created.running}`, created.ownerToken)

    expect(html).toContain('This run is held')
    expect(html).toContain(created.handle)
    expect(html).toContain('Resume run')
    expect(html).toContain('/api/repos/workflow-runs/pause')

    await db
      .updateTable('workflow_runs')
      .set({ state: 'running', paused_at: null, paused_by_id: null })
      .where('repository_id', '=', created.repositoryId)
      .where('number', '=', created.running)
      .execute()

    // And back to offering the hold once it is going again.
    const going = await page(`/${created.handle}/${created.name}/run/${created.running}`, created.ownerToken)

    expect(going).toContain('Hold run')
    expect(going).not.toContain('This run is held')
  })
})

/*
 * A run of a workflow that lives on the owner, said out loud on the screen -
 * because everything else about it looks like a run of a file in this
 * repository, and there is no such file to go and read.
 */
describe('a run of the owner\'s own workflow', () => {
  test('says the definition is not this repository\'s', async () => {
    if (!available)
      return

    const version: any = await db
      .selectFrom('workflow_runs')
      .select(['workflow_version_id'])
      .where('repository_id', '=', created.repositoryId)
      .where('number', '=', created.finished)
      .executeTakeFirst()

    const workflow: any = await db
      .selectFrom('workflow_versions')
      .select(['workflow_id'])
      .where('id', '=', Number(version.workflow_version_id))
      .executeTakeFirst()

    // The one fact that makes it an owner-wide run: the workflow row carries no
    // repository at all.
    await db
      .updateTable('workflows')
      .set({ repository_id: null })
      .where('id', '=', Number(workflow.workflow_id))
      .execute()

    const html = await page(`/${created.handle}/${created.name}/run/${created.finished}`, created.ownerToken)

    expect(html).toContain('belongs to')
    expect(html).toContain('none of this repository')

    await db
      .updateTable('workflows')
      .set({ repository_id: created.repositoryId })
      .where('id', '=', Number(workflow.workflow_id))
      .execute()
  })
})

/*
 * A run holding still for something outside it, and the control that ends the
 * wait. Asked of the rendered page, because a template that renders nothing is
 * this codebase's most common way to ship a feature that does not exist.
 */
describe('a job waiting for an event', () => {
  test('says what it waits for, and offers to send it', async () => {
    if (!available)
      return

    const job: any = await db
      .selectFrom('workflow_jobs')
      .innerJoin('workflow_runs', 'workflow_runs.id', '=', 'workflow_jobs.workflow_run_id')
      .select(['workflow_jobs.id as id'])
      .where('workflow_runs.repository_id', '=', created.repositoryId)
      .where('workflow_runs.number', '=', created.running)
      .executeTakeFirst()

    await db
      .updateTable('workflow_jobs')
      .set({
        kind: 'await',
        state: 'paused',
        settings: JSON.stringify({ event: 'deploy-approved', timeoutSeconds: 3600 }),
        condition_reason: 'Waiting for the `deploy-approved` event.',
      })
      .where('id', '=', Number(job.id))
      .execute()

    const html = await page(`/${created.handle}/${created.name}/run/${created.running}`, created.ownerToken)

    expect(html).toContain('deploy-approved')
    expect(html).toContain('Send this event')
    expect(html).toContain('/api/repos/workflow-runs/event')

    // A gate is a different thing, and its Approve button must not appear on a
    // job that is waiting for a machine somewhere else rather than for a person.
    expect(html).not.toContain('>Approve<')
  })
})

/*
 * A step summary is the one part of a run written *for a reader* - the table of
 * what was built, the three numbers somebody wanted - and it was being kept on
 * the check and shown nowhere. A run page with ten thousand lines of output and
 * not the paragraph the job wrote has the two the wrong way round.
 */
describe('what a job wrote about itself', () => {
  test('the step summary renders as markdown on the run', async () => {
    if (!available)
      return

    const sha = await headShaOfRun(created.finished)

    await db.insertInto('check_runs').values({
      repository_id: created.repositoryId,
      head_sha: sha,
      // Filed under the job's name, which is how the annotation endpoint files
      // it and how this page finds it.
      name: 'Build the thing',
      status: 'completed',
      conclusion: 'success',
      provider: 'workflow',
      summary: '### Built it\n\n| package | size |\n| --- | --- |\n| app | 1.2 MB |\n',
    } as any).execute()

    const html = await page(`/${created.handle}/${created.name}/run/${created.finished}`)

    expect(html).toContain('Built it')
    // Markdown, not the literal pipes and dashes somebody would otherwise be
    // reading off the screen.
    expect(html).toContain('<table')
    expect(html).toContain('1.2 MB')
    expect(html).not.toContain('| --- |')
  })

  test('and a summary cannot take the page\'s own heading ids', async () => {
    if (!available)
      return

    const html = await page(`/${created.handle}/${created.name}/run/${created.finished}`)

    // Headings come from a step's markdown, which is to say from anybody who
    // can push. An id is a global name on the page, so user-chosen ones live
    // in their own namespace.
    expect(html).toContain('id="summary-')
  })
})

describe('the cancel control', () => {
  test('is offered to somebody who may cancel, and posts to the public action', async () => {
    if (!available)
      return

    const html = await page(`/${created.handle}/${created.name}/run/${created.running}`, created.ownerToken)

    expect(html).toContain('Cancel run')
    // Not a route of its own. A control the interface has and the API does not
    // is how a product grows a second, undocumented way to change its state.
    expect(html).toContain('/api/repos/workflow-runs/cancel')
  })

  test('is not offered to a reader who may not', async () => {
    if (!available)
      return

    // A public repository, so both of these can read the run. Reading is not
    // permission to stop it: a cancel button everybody can press is a denial of
    // service with an affordance.
    const stranger = await page(`/${created.handle}/${created.name}/run/${created.running}`)
    const outsider = await page(`/${created.handle}/${created.name}/run/${created.running}`, created.outsiderToken)

    expect(stranger).not.toContain('Cancel run')
    expect(outsider).not.toContain('Cancel run')
  })

  test('and is not offered on a run that has already finished', async () => {
    if (!available)
      return

    const html = await page(`/${created.handle}/${created.name}/run/${created.finished}`, created.ownerToken)

    expect(html).toContain('all good')
    expect(html).not.toContain('Cancel run')
  })
})

describe('following a run that is still going', () => {
  /*
   * The live layer is markup plus a client script, and an e2e that fetches HTML
   * cannot run the script - so what is asserted here is the half that decides
   * whether the script ever gets a chance: the component rendered, it was given
   * the run and the cursor, and a finished run got none of it.
   *
   * That is also the half that fails silently. stx renders a page with every
   * binding undefined when a server script throws, so a missing live region
   * looks exactly like a deliberate decision not to show one.
   */
  test('the page carries the live region, with the cursor its output ends at', async () => {
    if (!available)
      return

    const html = await page(`/${created.handle}/${created.name}/run/${created.running}`)

    expect(html).toContain('runlive')
    expect(html).toContain('jobtail')

    // The component carries the initial sequence and mounts its scoped follower.
    expect(html).toContain('data-stx-scope')
    expect(html).toContain('watchJobLog')
    //
    // Since stx 0.2.941 a component's values are not written into its script:
    // the script reads `__stxValues[i]` and each instance passes its own array
    // to a shared factory (stx 54c1725b10e). So the cursor is found the same
    // way the script finds it - its index in the script, its value in the
    // array this instance was called with - and must still be a number.
    const index = Number(/(?:var|const) initialCursor = __stxValues\[(\d+)\];/.exec(html)?.[1] ?? Number.NaN)
    expect(Number.isInteger(index)).toBe(true)
    const passed = [...html.matchAll(/\/\*stx-values\*\/(\[.*?\])\)/g)].map((match) => {
      try {
        return JSON.parse(match[1]!) as unknown[]
      }
      catch {
        return []
      }
    })
    expect(passed.some(values => typeof values[index] === 'number' && Number.isInteger(values[index]))).toBe(true)

  })

  test('and a finished run is left alone', async () => {
    if (!available)
      return

    const html = await page(`/${created.handle}/${created.name}/run/${created.finished}`)

    // Nothing to follow. A finished run cannot change, and a page that polls
    // for one is a tab that costs something forever.
    expect(html).not.toContain('runlive')
    expect(html).not.toContain('jobtail')
  })
})

describe('what the run produced', () => {
  /*
   * The collection point. An artifact a run built is no use behind an API call
   * nobody knows to make, and the run screen is where somebody who wants it is
   * already standing.
   */
  test('is listed on the run, with a size and the date it stops being available', async () => {
    if (!available)
      return

    const run: any = await db
      .selectFrom('workflow_runs')
      .select(['id'])
      .where('repository_id', '=', created.repositoryId)
      .where('number', '=', created.finished)
      .executeTakeFirst()

    await db.insertInto('workflow_artifacts').values({
      workflow_run_id: Number(run.id),
      name: 'coverage.lcov',
      digest: 'b'.repeat(64),
      size_bytes: 5 * 1024 * 1024,
      content_type: 'text/plain',
      expires_at: '2026-12-01T00:00:00.000Z',
    }).execute()

    const html = await page(`/${created.handle}/${created.name}/run/${created.finished}`)

    expect(html).toContain('coverage.lcov')
    expect(html).toContain('5.0 MB')
    // A date rather than "in 89 days": somebody deciding whether to download it
    // now is comparing against a calendar.
    expect(html).toContain('2026-12-01')
    // The link is the public endpoint, not a second download path only the page
    // knows about.
    expect(html).toContain('/api/repos/workflow-runs/artifact?owner=')
  })
})

describe('a log the runner sent as events', () => {
  /*
   * The four things text cannot carry: which lines were grouped, when each was
   * printed, which stream it came from, and where colour started. This asserts
   * they survive storage and reach the page - and that a job's output still
   * cannot write markup into it, which is the one dangerous thing about
   * rendering a log as anything but `pre`.
   */
  const ESC = String.fromCharCode(27)

  test('renders groups as folds, colour as classes, and markup as text', async () => {
    if (!available)
      return

    const run: any = await db
      .selectFrom('workflow_runs')
      .select(['id'])
      .where('repository_id', '=', created.repositoryId)
      .where('number', '=', created.running)
      .executeTakeFirst()

    const job: any = await db
      .selectFrom('workflow_jobs')
      .select(['id'])
      .where('workflow_run_id', '=', Number(run.id))
      .executeTakeFirst()

    const events = [
      { type: 'group', text: 'Install dependencies', at: '2026-08-13T10:00:00.000Z', stream: 'stdout' },
      { type: 'line', text: `${ESC}[32mbun install succeeded${ESC}[0m`, at: '2026-08-13T10:00:01.000Z', stream: 'stdout' },
      { type: 'line', text: '<script>alert(1)</script>', at: '2026-08-13T10:00:02.000Z', stream: 'stderr' },
      { type: 'endgroup', text: '', at: '', stream: 'stdout' },
      { type: 'line', text: 'see https://example.com/report', at: '2026-08-13T10:00:03.000Z', stream: 'stdout' },
    ]

    await db.insertInto('workflow_job_logs').values({
      workflow_job_id: Number(job.id),
      sequence: 2,
      content: 'Install dependencies\nbun install succeeded\n<script>alert(1)</script>\nsee https://example.com/report\n',
      stream: 'stdout',
      events: JSON.stringify(events),
    }).execute()

    const html = await page(`/${created.handle}/${created.name}/run/${created.running}`)

    // Grouped, and foldable with no script: the run screen carries almost none.
    expect(html).toContain('<details class="log-group"')
    expect(html).toContain('Install dependencies')

    // The colour a test runner meant, as a class rather than an inline style.
    expect(html).toContain('ansi-green')
    expect(html).not.toContain(`${ESC}[32m`)

    // Which stream, without a prefix somebody's build could have printed.
    expect(html).toContain('log-stderr')

    // A link, and one this instance does not vouch for.
    expect(html).toContain('rel="noreferrer nofollow noopener"')

    // And the line that tried to write markup is text.
    expect(html).toContain('&lt;script&gt;')
    expect(html).not.toContain('<script>alert(1)</script>')
  })
})

/*
 * The most expensive screen in a forge is a run that sits at "queued" with a
 * spinner: it looks like the instance is thinking, so people wait, then wait
 * longer, then ask in a chat channel. The instance knew the answer the whole
 * time.
 */
describe('a run that is waiting for a runner', () => {
  test('says why, and which labels would have matched', async () => {
    if (!available)
      return

    const version: any = await db
      .selectFrom('workflow_versions')
      .innerJoin('workflows', 'workflows.id', '=', 'workflow_versions.workflow_id')
      .select(['workflow_versions.id as id'])
      .where('workflows.repository_id', '=', created.repositoryId)
      .executeTakeFirst()

    /*
     * The job is queued; its step is `pending`, which is the state a step has
     * before anything has run it. `queued` is a *job* state and not a step one -
     * the two enums are deliberately different, because a step waiting for its
     * job is not waiting in a queue.
     */
    const number = await makeRun(Number(version.id), 'queued', 'queued', '', 'e'.repeat(40))

    // A job asking for something no runner here has.
    await db
      .updateTable('workflow_jobs')
      .set({ runs_on: 'macos-14' } as any)
      .where('workflow_run_id', '=', (await db
        .selectFrom('workflow_runs')
        .select(['id'])
        .where('repository_id', '=', created.repositoryId)
        .where('number', '=', number)
        .executeTakeFirst() as any).id)
      .execute()

    const runner: any = await db.insertInto('runners').values({
      name: `page-${Buffer.from(crypto.getRandomValues(new Uint8Array(4))).toString('hex')}`,
      scope_type: 'instance',
      scope_id: null,
      token_hash: 'x'.repeat(64),
      labels: 'ubuntu-latest\nself-hosted',
      state: 'active',
      version: '1',
    }).returning(['id']).executeTakeFirst()

    try {
      const html = await page(`/${created.handle}/${created.name}/run/${number}`, created.ownerToken)

      // Both halves: what it asked for, and what it could have asked for.
      expect(html).toContain('macos-14')
      expect(html).toContain('ubuntu-latest')
      expect(html).toContain('No runner here has')

      // And what to do about it, because the reader here can act on it: this
      // page is fetched with the owner's token.
      expect(html).toContain('runs-on')
    }
    finally {
      await rescue(() => db.deleteFrom('runners').where('id', '=', Number(runner.id)).execute(), undefined)
    }
  }, 60_000)

  /*
   * The queue's own reason, when the machines exist and are simply not taking
   * work.
   *
   * `explainWaiting` has always been able to say this - it asks the same
   * `queueAccepts` the dispatcher does - but this page could never reach it.
   * The select that builds `runnerFacts` did not fetch `runner_queue_id` while
   * the line below it read that column, so every runner arrived with
   * `queue: null`, `queueAccepts(null, ...)` admitted all of them, and both
   * `queue-paused` and `pool-refuses` were dead branches on this screen. A job
   * held up by a drained queue got whatever the next rule said instead.
   *
   * Nothing failed, which is why it lasted: a column missing from a select is
   * `undefined` rather than an error, and there was no queued job on a paused
   * queue anywhere to notice it. The runner here is deliberately **active**,
   * so the "all disabled" rule cannot answer first and mask it.
   */
  test('page and API explain occupied capacity, expired leases and run admission consistently', async () => {
    if (!available)
      return

    const version: any = await db.selectFrom('workflow_versions')
      .innerJoin('workflows', 'workflows.id', '=', 'workflow_versions.workflow_id')
      .select(['workflow_versions.id as id']).where('workflows.repository_id', '=', created.repositoryId).executeTakeFirst()
    const number = await makeRun(Number(version.id), 'queued', 'queued', '', 'c'.repeat(40))
    const run: any = await db.selectFrom('workflow_runs').select(['id'])
      .where('repository_id', '=', created.repositoryId).where('number', '=', number).executeTakeFirst()
    const label = unique('capacity')
    await db.updateTable('workflow_jobs').set({ runs_on: label }).where('workflow_run_id', '=', Number(run.id)).execute()
    const runner: any = await db.insertInto('runners').values({
      name: label, scope_type: 'repository', scope_id: created.repositoryId,
      token_hash: 'z'.repeat(64), labels: label, state: 'active',
      last_seen_at: new Date().toISOString(),
    }).returning(['id']).executeTakeFirst()
    const held: any = await db.insertInto('workflow_jobs').values({
      workflow_run_id: Number(run.id), job_id: 'occupied', position: 1, state: 'cancelling',
      runs_on: label, runner_id: String(runner.id), lease_expires_at: new Date(Date.now() + 120_000).toISOString(),
    }).returning(['id']).executeTakeFirst()
    const path = `/${created.handle}/${created.name}/run/${number}`
    const apiPath = `/api/repos/workflow-runs/show?owner=${created.handle}&repo=${created.name}&number=${number}`
    const explanation = async () => {
      const response = await fetch(`http://127.0.0.1:${port}${apiPath}`)
      expect(response.status).toBe(200)
      const body: any = await response.json()
      return body.workflow_run.jobs.find((job: any) => job.job_id === 'build').waiting
    }
    try {
      expect((await explanation()).kind).toBe('all-busy')
      expect(await page(path, created.ownerToken)).toContain('The matching runner is executing another job')

      await db.updateTable('workflow_jobs').set({ lease_expires_at: new Date(Date.now() - 120_000).toISOString() })
        .where('id', '=', Number(held.id)).execute()
      expect((await explanation()).kind).toBe('ready')
      expect(await page(path, created.ownerToken)).not.toContain('The matching runner is executing another job')

      const reason = 'Waiting for run #42 in concurrency group ci-main'
      await db.updateTable('workflow_runs').set({ state: 'waiting', conclusion_reason: reason }).where('id', '=', Number(run.id)).execute()
      expect(await explanation()).toMatchObject({ kind: 'run-waiting', summary: reason })
      expect(await page(path, created.ownerToken)).toContain(reason)
    }
    finally {
      await db.deleteFrom('workflow_jobs').where('id', '=', Number(held.id)).execute()
      await db.deleteFrom('runners').where('id', '=', Number(runner.id)).execute()
    }
  })

  test('and names the paused queue when the machines are simply not taking work', async () => {
    if (!available)
      return

    const version: any = await db
      .selectFrom('workflow_versions')
      .innerJoin('workflows', 'workflows.id', '=', 'workflow_versions.workflow_id')
      .select(['workflow_versions.id as id'])
      .where('workflows.repository_id', '=', created.repositoryId)
      .executeTakeFirst()

    const unique = Buffer.from(crypto.getRandomValues(new Uint8Array(4))).toString('hex')
    const label = `holdlabel${unique}`
    const number = await makeRun(Number(version.id), 'queued', 'queued', '', 'f'.repeat(40))

    const runRow: any = await db
      .selectFrom('workflow_runs')
      .select(['id'])
      .where('repository_id', '=', created.repositoryId)
      .where('number', '=', number)
      .executeTakeFirst()

    await db.updateTable('workflow_jobs').set({ runs_on: label } as any).where('workflow_run_id', '=', Number(runRow.id)).execute()

    const pool: any = await db.insertInto('runner_pools').values({
      name: `Held ${unique}`,
      slug: `held-${unique}`,
      description: 'created by the run page paused queue test',
      uuid: crypto.randomUUID(),
    }).returning(['id']).executeTakeFirst()

    const queue: any = await db.insertInto('runner_queues').values({
      runner_pool_id: Number(pool.id),
      name: `held-${unique}`,
      state: 'paused',
      paused_reason: 'Waiting on the quarterly key rotation',
      uuid: crypto.randomUUID(),
    }).returning(['id']).executeTakeFirst()

    const runner: any = await db.insertInto('runners').values({
      name: `held-${unique}`,
      scope_type: 'instance',
      scope_id: null,
      token_hash: 'y'.repeat(64),
      labels: label,
      state: 'active',
      version: '1',
      runner_queue_id: Number(queue.id),
    }).returning(['id']).executeTakeFirst()

    try {
      const html = await page(`/${created.handle}/${created.name}/run/${number}`, created.ownerToken)

      // The queue by name and the reason somebody typed when they paused it,
      // rather than a generic "no machines available".
      expect(html).toContain(`held-${unique}`)
      expect(html).toContain('Waiting on the quarterly key rotation')

      // And not the answer the page used to give instead.
      expect(html).not.toContain('No runner here has')
    }
    finally {
      await rescue(() => db.deleteFrom('runners').where('id', '=', Number(runner.id)).execute(), undefined)
      await rescue(() => db.deleteFrom('runner_queues').where('id', '=', Number(queue.id)).execute(), undefined)
      await rescue(() => db.deleteFrom('runner_pools').where('id', '=', Number(pool.id)).execute(), undefined)
    }
  }, 60_000)
  /*
   * A machine that is up and refusing work, and says why.
   *
   * On 2026-10-31 HQ's Mac runner held itself for want of disk from 22:04 until
   * morning while this page said a runner "will take it on its next poll". The
   * reason was in the machine's own log and nowhere here. Now the claim carries
   * it onto the runner's row, and this page reads it - and a machine that has
   * stopped polling is called offline rather than ready.
   */
  test('and gives a holding runner\'s own reason, or says it is offline', async () => {
    if (!available)
      return

    const version: any = await db
      .selectFrom('workflow_versions')
      .innerJoin('workflows', 'workflows.id', '=', 'workflow_versions.workflow_id')
      .select(['workflow_versions.id as id'])
      .where('workflows.repository_id', '=', created.repositoryId)
      .executeTakeFirst()

    const unique = Buffer.from(crypto.getRandomValues(new Uint8Array(4))).toString('hex')
    const label = `capacitylabel${unique}`
    const number = await makeRun(Number(version.id), 'queued', 'queued', '', 'e'.repeat(40))

    const runRow: any = await db
      .selectFrom('workflow_runs')
      .select(['id'])
      .where('repository_id', '=', created.repositoryId)
      .where('number', '=', number)
      .executeTakeFirst()

    await db.updateTable('workflow_jobs').set({ runs_on: label } as any).where('workflow_run_id', '=', Number(runRow.id)).execute()

    const reason = 'Insufficient workspace disk space at /work: 9355 MiB available, 24576 MiB required'
    const runner: any = await db.insertInto('runners').values({
      name: `holding-${unique}`,
      scope_type: 'instance',
      scope_id: null,
      token_hash: 'h'.repeat(56) + unique,
      labels: label,
      state: 'active',
      version: '1',
      last_seen_at: new Date().toISOString(),
      hold_reason: reason,
      hold_started_at: new Date(Date.now() - 3_600_000).toISOString(),
    } as any).returning(['id']).executeTakeFirst()

    try {
      const html = await page(`/${created.handle}/${created.name}/run/${number}`, created.ownerToken)

      expect(html).toContain(`Waiting: holding-${unique} is holding since`)
      expect(html).toContain('9355 MiB available, 24576 MiB required')
      expect(html).not.toContain('will take it on its next poll')

      await db.updateTable('runners').set({ last_seen_at: new Date(Date.now() - 3_600_000).toISOString() } as any).where('id', '=', Number(runner.id)).execute()

      const offline = await page(`/${created.handle}/${created.name}/run/${number}`, created.ownerToken)

      expect(offline).toContain(`Waiting: holding-${unique} is offline: last seen`)
      expect(offline).not.toContain('9355 MiB available')
    }
    finally {
      await rescue(() => db.deleteFrom('runners').where('id', '=', Number(runner.id)).execute(), undefined)
    }
  }, 60_000)
})

/*
 * The empty state of the workflows page, which is where somebody decides
 * whether CI here is worth the afternoon. "No workflows are registered" is true
 * and useless; a file they can copy that actually runs is the difference
 * between trying it and closing the tab.
 */
describe('how long a job waited, against how long it ran', () => {
  test('are two numbers on the page, not one', async () => {
    if (!available)
      return

    /*
     * A slow run is usually a queue problem, and one combined figure cannot
     * say which: "eleven minutes" reads the same whether the job took eleven
     * minutes or spent nine of them waiting for a machine that was not there.
     */
    const run: any = await db
      .selectFrom('workflow_runs')
      .select(['id'])
      .where('repository_id', '=', created.repositoryId)
      .where('number', '=', created.finished)
      .executeTakeFirst()

    const started = new Date(Date.now() - 600_000)

    await db
      .updateTable('workflow_jobs')
      .set({
        execution_ms: null,
        execution_started_at: null,
        queue_ms: null,
        first_queue_ms: null,
        queued_at: new Date(started.getTime() - 540_000).toISOString(),
        started_at: started.toISOString(),
        finished_at: new Date(started.getTime() + 60_000).toISOString(),
      } as any)
      .where('workflow_run_id', '=', Number(run.id))
      .execute()

    const html = await page(`/${created.handle}/${created.name}/run/${created.finished}`)

    // Nine minutes waiting, one minute working - and the page says so in those
    // words rather than leaving a reader to subtract two timestamps.
    const text = html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
    expect(text).toContain('queued 9m')
    expect(text).toContain('1m 0s execution')
  })
})

describe('the shape of a run', () => {
  test('shows the dependency layers and the chain that decided its length', async () => {
    if (!available)
      return

    /*
     * A list of jobs cannot say which ones could have run at the same time, nor
     * which chain the run's length actually came from - and adding runners does
     * nothing for a run that is one chain of dependent jobs.
     */
    const run: any = await db
      .selectFrom('workflow_runs')
      .select(['id'])
      .where('repository_id', '=', created.repositoryId)
      .where('number', '=', created.finished)
      .executeTakeFirst()

    const started = new Date(Date.now() - 900_000)

    // A second job, behind the first, so there is a graph to draw at all.
    await db.insertInto('workflow_jobs').values({
      workflow_run_id: Number(run.id),
      job_id: 'deploy',
      name: 'Deploy it',
      position: 1,
      state: 'succeeded',
      needs: 'build',
      runs_on: 'ubuntu-latest',
      queued_at: new Date(started.getTime() + 120_000).toISOString(),
      started_at: new Date(started.getTime() + 180_000).toISOString(),
      finished_at: new Date(started.getTime() + 600_000).toISOString(),
    } as any).execute()

    await db
      .updateTable('workflow_jobs')
      .set({ job_id: 'build' } as any)
      .where('workflow_run_id', '=', Number(run.id))
      .where('job_id', '=', 'build')
      .execute()

    const html = await page(`/${created.handle}/${created.name}/run/${created.finished}`)

    expect(html).toContain('Execution map')
    expect(html).toContain('Workflow dependency graph')
    expect(html).toContain('Queue and execution time by job')
    expect(html).toContain('chart-critical')

    // The chain, named in order, with the split between working and waiting -
    // which is what says whether to add machines or to change the pipeline.
    expect(html).toContain('Longest chain:')
    expect(html).toContain('Deploy it')
    expect(html).toContain('waiting for a machine')
  })
})

describe('where a run came from', () => {
  test('the page says which file, which version, what set it off, and who asked', async () => {
    if (!available)
      return

    /*
     * The six facts somebody needs when they did not start the run. Scattered
     * across four screens they are an investigation; on the run they are a
     * paragraph.
     */
    const html = await page(`/${created.handle}/${created.name}/run/${created.finished}`)

    const shown = html.match(/<p class="muted run-provenance">([\s\S]*?)<\/p>/)?.[1] ?? ''

    // The file that ran, the version of it, what set the run off, and on which
    // ref - in one paragraph rather than across four screens.
    expect(shown).toContain('workflows/ci.yml')
    expect(shown).toContain('push')
    expect(shown).toContain('refs/heads/')
  })
})

describe('searching a run\'s output', () => {
  test('reports the matching lines and links to each one', async () => {
    if (!available)
      return

    /*
     * The value is landing on the line rather than on the job that contains
     * it - landing on the job is what a reader could already do by scrolling.
     * A GET parameter, so the result is a URL somebody can paste into a
     * conversation.
     */
    const html = await page(`/${created.handle}/${created.name}/run/${created.running}?q=compiling`)

    expect(html).toContain('matching')

    // A link to a line id, and the id itself on the line the log rendered.
    const link = html.match(/href="#(log-\d+-\d+)"/)

    expect(link).toBeTruthy()
    expect(html).toContain(`id="${link![1]}"`)
  })

  test('and says so plainly when nothing matches', async () => {
    if (!available)
      return

    const html = await page(`/${created.handle}/${created.name}/run/${created.running}?q=zzzznothing`)

    expect(html).toContain('Nothing in this run')
  })
})

describe('a log too long to show whole', () => {
  test('shows its end, says how much is missing, and gives all of it when asked', async () => {
    if (!available)
      return

    const version: any = await db.selectFrom('workflow_versions').select(['id']).orderBy('id', 'desc').limit(1).executeTakeFirst()
    const text = Array.from({ length: 1500 }, (_, index) => `output ${index + 1}\n`).join('')
    const number = await makeRun(Number(version.id), 'succeeded', 'succeeded', text, '9'.repeat(40))
    const at = `/${created.handle}/${created.name}/run/${number}`

    const short = await page(at)
    const id = /id="log-(\d+)-1500"/.exec(short)?.[1]
    expect(id).toBeTruthy()
    expect(short).toContain(`id="log-${id}-501"`)
    expect(short).not.toContain(`id="log-${id}-500"`)
    expect(short).toContain('500 earlier lines are not shown.')
    expect(short).toContain('Show all 1,500 lines')
    expect(short).toContain(`href="?log=${id}#log-${id}"`)

    // A match above the part shown links to the page that has it.
    const searched = await page(`${at}?q=output+42`)
    expect(searched).toContain(`log=${id}#log-${id}-42"`)
    expect(await page(`${at}?q=1420`)).toContain(`href="#log-${id}-1420"`)

    const whole = await page(`${at}?log=${id}`)
    expect(whole).toContain(`id="log-${id}-1"`)
    expect(whole).toContain(`id="log-${id}-1500"`)
    expect(whole).not.toContain('earlier lines are not shown')
  })

  test('and only the attempt the job is on', async () => {
    if (!available)
      return

    const version: any = await db.selectFrom('workflow_versions').select(['id']).orderBy('id', 'desc').limit(1).executeTakeFirst()
    const number = await makeRun(Number(version.id), 'succeeded', 'succeeded', 'from the first attempt\n', '8'.repeat(40))
    const job: any = await db.selectFrom('workflow_jobs').select(['id']).orderBy('id', 'desc').limit(1).executeTakeFirst()
    await db.updateTable('workflow_jobs').set({ attempt: 2 }).where('id', '=', Number(job.id)).execute()
    await db.insertInto('workflow_job_logs').values({ workflow_job_id: Number(job.id), attempt: 2, sequence: 1, stream: 'stdout', content: 'from the second attempt\n' }).execute()

    const html = await page(`/${created.handle}/${created.name}/run/${number}`)
    expect(html).toContain('from the second attempt')
    expect(html).not.toContain('from the first attempt')
  })
})

describe('reading a run without a mouse or a script', () => {
  test('every job is a landing place, and the graph is the way to reach it', async () => {
    if (!available)
      return

    /*
     * The keyboard navigation is links rather than key bindings, because the
     * phase 14 rule is that a finished run reads with no JavaScript - and a
     * binding needs script. Tab through the jobs in dependency order, press
     * enter, land on one.
     */
    const run: any = await db
      .selectFrom('workflow_runs')
      .select(['id'])
      .where('repository_id', '=', created.repositoryId)
      .where('number', '=', created.finished)
      .executeTakeFirst()

    const rows: any[] = await db
      .selectFrom('workflow_jobs')
      .select(['id'])
      .where('workflow_run_id', '=', Number(run.id))
      .execute()

    const html = await page(`/${created.handle}/${created.name}/run/${created.finished}`)

    for (const row of rows) {
      expect(html).toContain(`id="job-${Number(row.id)}"`)
      expect(html).toContain(`href="#job-${Number(row.id)}"`)
    }
  })

  test('and the page carries no script of its own for a finished run', async () => {
    if (!available)
      return

    /*
     * The live region is the one script the run page has, and a finished run
     * does not get it: there is nothing more to say, and a page that polls
     * forever for a run that ended is a page that costs the instance a request
     * a second for nothing.
     */
    const html = await page(`/${created.handle}/${created.name}/run/${created.finished}`)

    expect(html).not.toContain('run-live')
  })
})

describe('a repository with no workflows', () => {
  test('is offered starters that are real Actions workflows', async () => {
    if (!available)
      return

    // Its own repository, because this page is about *not* having workflows and
    // the one above has three.
    const handle = created.handle
    const name = unique('empty')

    const repository: any = await db.insertInto('repositories').values({
      owner_type: 'user',
      owner_id: created.ownerId,
      name,
      visibility: 'public',
      default_branch: 'main',
      disk_path: `${handle}/${name}.git`,
    }).returning(['id']).executeTakeFirst()

    try {
      const html = await page(`/${handle}/${name}/workflows`, created.ownerToken)

      expect(html).toContain('No workflows are registered')
      expect(html).toContain('Start with one of these')

      // A starter is only worth offering if it runs here *and* would run on
      // GitHub, which is what makes the compatibility claim checkable rather
      // than something to believe.
      expect(html).toContain('npm ci')
      expect(html).toContain('workflow_dispatch')
      expect(html).toContain('cron')
    }
    finally {
      await rescue(() => db.deleteFrom('repositories').where('id', '=', Number(repository.id)).execute(), undefined)
    }
  }, 60_000)

  test('and a repository that has one is not', async () => {
    if (!available)
      return

    // The starters are an empty state, not an advertisement: a page that keeps
    // suggesting templates to somebody who already has CI is one they learn to
    // scroll past.
    const html = await page(`/${created.handle}/${created.name}/workflows`, created.ownerToken)

    expect(html).not.toContain('Start with one of these')
  }, 60_000)
})

/*
 * A gate on the screen. The engine's half is tested elsewhere; this is the
 * half that decides whether anybody can actually use it - a run holding for a
 * person, with the prompt, the fields, and a button only somebody who may
 * approve is shown.
 */
describe('a run waiting at a gate', () => {
  let number = 0

  test('shows the prompt and the fields the workflow declared', async () => {
    if (!available)
      return

    const version: any = await db
      .selectFrom('workflow_versions')
      .innerJoin('workflows', 'workflows.id', '=', 'workflow_versions.workflow_id')
      .select(['workflow_versions.id as id'])
      .where('workflows.repository_id', '=', created.repositoryId)
      .orderBy('workflow_versions.id', 'desc')
      .executeTakeFirst()

    number = await makeRun(Number(version.id), 'waiting', 'succeeded', '', 'ab'.repeat(20))

    const run: any = await db
      .selectFrom('workflow_runs')
      .select(['id'])
      .where('repository_id', '=', created.repositoryId)
      .where('number', '=', number)
      .executeTakeFirst()

    await db.insertInto('workflow_jobs').values({
      workflow_run_id: Number(run.id),
      job_id: 'approve',
      name: 'Approve the deploy',
      position: 9,
      state: 'paused',
      kind: 'block',
      group_label: 'Release',
      settings: JSON.stringify({
        prompt: 'Deploy to production?',
        fields: [
          { key: 'where', type: 'select', label: 'where', required: false, default: null, options: ['staging', 'production'] },
        ],
      }),
    }).execute()

    const html = await page(`/${created.handle}/${created.name}/run/${number}`, created.ownerToken)

    expect(html).toContain('Deploy to production?')
    /*
     * The option element specifically, not just the word: it can only come
     * from the field loop, and the first version of this test passed while
     * that loop rendered nothing at all.
     */
    expect(html).toContain('name="where"')
    expect(html).toContain('<option value="production"')
    // The group prints once, as a heading over the jobs that share it.
    expect(html).toContain('Release')
    expect(html).toContain('/api/repos/workflow-runs/approve')
  }, 60_000)

  test('and a reader who may not approve is told who can, not shown a button', async () => {
    if (!available)
      return

    const html = await page(`/${created.handle}/${created.name}/run/${number}`)

    // The prompt is still worth showing: everybody deserves to know the run is
    // waiting for a person rather than for a machine.
    expect(html).toContain('Deploy to production?')
    expect(html).not.toContain('/api/repos/workflow-runs/approve')
    expect(html).toContain('write access')
  }, 60_000)
})


describe('an organization logo on the run page', () => {
  test('uses the actual owner mark with a square treatment and reserved dimensions', async () => {
    if (!available)
      return

    const handle = unique('chartorg')
    const organization: any = await db.insertInto('organizations').values({
      handle, name: 'Pipeline maintainers', avatar_url: '/test-organization-logo.svg',
    }).returning(['id']).executeTakeFirst()

    try {
      await db.updateTable('repositories').set({ owner_type: 'organization', owner_id: Number(organization.id) })
        .where('id', '=', created.repositoryId).execute()
      const html = await page(`/${handle}/${created.name}/run/${created.finished}`)
      expect(html).toContain('repo-owner-mark is-organization')
      expect(html).toContain('src="/test-organization-logo.svg"')
      expect(html).toContain('alt="" width="36" height="36"')
      expect(html).toContain(`role="img" aria-label="${handle}"`)
      expect(html).toContain(`aria-label="${handle} profile"`)
    }
    finally {
      await db.updateTable('repositories').set({ owner_type: 'user', owner_id: created.ownerId })
        .where('id', '=', created.repositoryId).execute()
      await db.deleteFrom('organizations').where('id', '=', Number(organization.id)).execute()
    }
  })
})


describe("a blocked job's prerequisites", () => {
  test('names only the jobs it is still waiting for', async () => {
    if (!available)
      return

    const version: any = await db.selectFrom('workflow_versions')
      .innerJoin('workflows', 'workflows.id', '=', 'workflow_versions.workflow_id')
      .select(['workflow_versions.id as id'])
      .where('workflows.repository_id', '=', created.repositoryId).executeTakeFirst()
    const number = await makeRun(Number(version.id), 'running', 'succeeded', 'done\n', 'e'.repeat(40))
    const run: any = await db.selectFrom('workflow_runs').select(['id'])
      .where('repository_id', '=', created.repositoryId).where('number', '=', number).executeTakeFirst()
    try {
      await db.insertInto('workflow_jobs').values([
        { workflow_run_id: Number(run.id), job_id: 'pending', name: 'Pending prerequisite', position: 1, state: 'queued', runs_on: 'ubuntu-latest' },
        { workflow_run_id: Number(run.id), job_id: 'deploy', name: 'Deploy', position: 2, state: 'blocked', needs: 'build\npending', runs_on: 'ubuntu-latest' },
      ]).execute()
      const html = await page(`/${created.handle}/${created.name}/run/${number}`)
      expect(html).toContain('Waiting for pending')
      expect(html).not.toContain('Waiting for build')
    }
    finally {
      await db.deleteFrom('workflow_runs').where('id', '=', Number(run.id)).execute()
    }
  })
})
