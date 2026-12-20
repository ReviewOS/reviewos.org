// Taking over work from a machine that stopped answering, against real rows.
//
// Two ways a lapsed lease used to go wrong at claim time. A takeover left the
// job's attempt and lost-runner count where they were, so the new machine's
// log was dropped as a repeat of the dead one's and a job that kills its
// machine was handed out forever. And every live running job came back as a
// claim candidate, so fifty of them starved the queue behind them.
//
// Every runner here is scoped to this test's own repository, so work other
// suites leave queued on the instance cannot answer for it.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { claimNextJob } from '../../app/Actions/Runner/claim'
import { hashToken } from '../../app/Actions/Runner/authenticate'
import { leaseUntil, MAX_LOST_ATTEMPTS, splitLabels } from '../../app/Actions/Runner/protocol'
import { dispatchPush } from '../../app/Actions/Workflow/dispatch'
import { syncWorkflowFile } from '../../app/Actions/Workflow/sync'

const created = { ownerId: 0, repositoryId: 0, handle: '', name: '', runnerIds: [] as number[], poolIds: [] as number[], queueIds: [] as number[] }

let available = false
let db: any = null

const nobodyReclaimed = async (): Promise<Set<string>> => new Set()

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

const CI = `name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: build
`

async function makeRunner(over: Record<string, unknown> = {}): Promise<{ id: number, state: string, scopeType: string, scopeId: number, labels: string[] }> {
  const row: any = await db
    .insertInto('runners')
    .values({
      name: unique('runner'),
      scope_type: 'repository',
      scope_id: created.repositoryId,
      token_hash: hashToken(unique('tok')),
      labels: 'ubuntu-latest',
      state: 'active',
      ...over,
    })
    .returning(['id'])
    .executeTakeFirst()

  const id = Number(row.id)
  created.runnerIds.push(id)
  return { id, state: 'active', scopeType: 'repository', scopeId: created.repositoryId, labels: splitLabels('ubuntu-latest') }
}

/** A fresh run, and its one job. */
async function freshJob(): Promise<{ runId: number, jobId: number }> {
  const sha = Buffer.from(crypto.getRandomValues(new Uint8Array(20))).toString('hex')
  const result = await dispatchPush({ repositoryId: created.repositoryId, event: { ref: 'refs/heads/main' }, headSha: sha })
  const runId = result.created[0]!
  const job: any = await db.selectFrom('workflow_jobs').select(['id']).where('workflow_run_id', '=', runId).where('job_id', '=', 'build').executeTakeFirst()
  return { runId, jobId: Number(job.id) }
}

/** Leave nothing of this repository's claimable, so each test starts from an empty board. */
async function clearBoard(): Promise<void> {
  const runs: any[] = await db.selectFrom('workflow_runs').select(['id']).where('repository_id', '=', created.repositoryId).execute()
  if (runs.length > 0)
    await db.updateTable('workflow_jobs').set({ state: 'cancelled' }).where('workflow_run_id', 'in', runs.map(run => Number(run.id))).execute()
}

async function jobRow(id: number): Promise<any> {
  return db.selectFrom('workflow_jobs').select(['id', 'state', 'runner_id', 'attempt', 'lost_runners']).where('id', '=', id).executeTakeFirst()
}

/** Held by a machine that went quiet ten minutes ago. */
async function strand(jobId: number, runnerId: number, lost = 0): Promise<void> {
  await db.updateTable('workflow_jobs').set({
    state: 'running',
    runner_id: String(runnerId),
    lease_expires_at: leaseUntil(new Date(Date.now() - 600_000), 0),
    attempt: 1,
    lost_runners: lost,
  }).where('id', '=', jobId).execute()
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    await injectGlobalAutoImports()
    db = (globalThis as any).db
    await db.selectFrom('users').select(['id']).limit(1).execute()

    created.handle = unique('rcr')
    const owner: any = await db
      .insertInto('users')
      .values({ name: 'Runner Recovery', email: `${created.handle}@example.com`, handle: created.handle, password: 'x' })
      .returning(['id'])
      .executeTakeFirst()
    created.ownerId = Number(owner?.id)

    created.name = unique('repo')
    const repository: any = await db
      .insertInto('repositories')
      .values({
        owner_type: 'user',
        owner_id: created.ownerId,
        name: created.name,
        description: 'created by the runner claim recovery end to end test',
        visibility: 'public',
        default_branch: 'main',
        disk_path: `${created.handle}/${created.name}.git`,
      })
      .returning(['id'])
      .executeTakeFirst()
    created.repositoryId = Number(repository?.id)

    await syncWorkflowFile({
      repositoryId: created.repositoryId,
      ownerType: 'user',
      ownerId: created.ownerId,
      path: '.github/workflows/ci.yml',
      source: CI,
      sha: 'a'.repeat(40),
    })

    available = true
  }
  catch (error) {
    console.warn(`[runner-claim-recovery] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 120_000)

afterAll(async () => {
  try {
    for (const id of created.runnerIds)
      await db.deleteFrom('runners').where('id', '=', id).execute()
    for (const id of created.queueIds)
      await db.deleteFrom('runner_queues').where('id', '=', id).execute()
    for (const id of created.poolIds) {
      await db.deleteFrom('runner_pool_repositories').where('runner_pool_id', '=', id).execute()
      await db.deleteFrom('runner_pools').where('id', '=', id).execute()
    }
    if (created.repositoryId)
      await db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute()
    if (created.ownerId)
      await db.deleteFrom('users').where('id', '=', created.ownerId).execute()
  }
  catch { /* the next run uses fresh names */ }
})

describe('taking over a lapsed lease', () => {
  test('starts a new attempt and counts the machine that was lost', async () => {
    if (!available)
      return

    await clearBoard()
    const { jobId } = await freshJob()
    const dead = await makeRunner()
    await strand(jobId, dead.id)

    const alive = await makeRunner()
    const claimed = await claimNextJob(alive, new Date(), { reclaimed: nobodyReclaimed })

    expect(claimed?.jobId).toBe(jobId)

    // A new attempt, so the new machine's log is not a repeat of the old one's.
    const after = await jobRow(jobId)
    expect(String(after.runner_id)).toBe(String(alive.id))
    expect(Number(after.attempt)).toBe(2)
    expect(Number(after.lost_runners)).toBe(1)
  })

  test('a machine the cloud took back is not counted against the job', async () => {
    if (!available)
      return

    await clearBoard()
    const { jobId } = await freshJob()
    const dead = await makeRunner()
    await strand(jobId, dead.id)

    const alive = await makeRunner()
    const claimed = await claimNextJob(alive, new Date(), { reclaimed: async ids => new Set(ids) })

    expect(claimed?.jobId).toBe(jobId)
    const after = await jobRow(jobId)
    expect(Number(after.attempt)).toBe(2)
    expect(Number(after.lost_runners)).toBe(0)
  })

  test('a job that has lost too many machines is not handed to another', async () => {
    if (!available)
      return

    await clearBoard()
    const { jobId } = await freshJob()
    const dead = await makeRunner()
    await strand(jobId, dead.id, MAX_LOST_ATTEMPTS - 1)

    const alive = await makeRunner()
    expect(await claimNextJob(alive, new Date(), { reclaimed: nobodyReclaimed })).toBeNull()

    // Left exactly as it was, for the sweep to fail with the reason.
    const after = await jobRow(jobId)
    expect(String(after.runner_id)).toBe(String(dead.id))
    expect(Number(after.attempt)).toBe(1)
  })
})

describe('live work does not crowd out the queue', () => {
  test('a queued job is found behind more than fifty running ones', async () => {
    if (!available)
      return

    await clearBoard()
    const busy = await freshJob()
    const holder = await makeRunner()
    const template: any = await db.selectFrom('workflow_jobs').selectAll().where('id', '=', busy.jobId).executeTakeFirst()

    // Sixty jobs held on live leases, all older than the queued one and so all
    // ahead of it in the claim's order.
    const lease = leaseUntil(new Date())
    await db.updateTable('workflow_jobs').set({ state: 'running', runner_id: String(holder.id), lease_expires_at: lease }).where('id', '=', busy.jobId).execute()
    for (let index = 0; index < 59; index++) {
      const { id: _id, uuid: _uuid, ...copy } = template
      await db.insertInto('workflow_jobs').values({
        ...copy,
        job_id: `build-${index}`,
        state: 'running',
        runner_id: String(holder.id),
        lease_expires_at: lease,
      }).execute()
    }

    const waiting = await freshJob()
    const runner = await makeRunner()
    const claimed = await claimNextJob(runner, new Date(), { reclaimed: nobodyReclaimed })

    expect(claimed?.jobId).toBe(waiting.jobId)
  }, 60_000)
})

describe('a job its pool refuses after the claim', () => {
  test('is failed through the report path, so the lease goes and the run settles', async () => {
    if (!available)
      return

    await clearBoard()
    const { runId, jobId } = await freshJob()

    // A vendored plugin belongs to one repository, so a pool that attaches one
    // refuses every job - deterministically, and without the network.
    const pool: any = await db.insertInto('runner_pools').values({ name: unique('pool'), slug: unique('pool'), plugins: '.reviewos/plugins/profiler' }).returning(['id']).executeTakeFirst()
    created.poolIds.push(Number(pool.id))
    const queue: any = await db.insertInto('runner_queues').values({ runner_pool_id: Number(pool.id), name: unique('queue'), state: 'active' }).returning(['id']).executeTakeFirst()
    created.queueIds.push(Number(queue.id))

    const token = unique('tok-')
    await makeRunner({ token_hash: hashToken(token), runner_queue_id: Number(queue.id) })

    const ClaimJob = (await import('../../app/Actions/Runner/ClaimJobAction')).default as any
    const answer: Response = await ClaimJob.handle({
      url: 'http://127.0.0.1/api/runner/claim',
      headers: new Headers({ 'authorization': `Bearer ${token}`, 'X-Runner-Protocol': '2' }),
      get: () => undefined,
    })
    const body: any = await answer.json()

    expect(body.job).toBeNull()
    expect(String(body.error)).toContain('vendored plugin')

    const job: any = await db.selectFrom('workflow_jobs').select(['state', 'runner_id', 'lease_expires_at', 'job_token_hash', 'error']).where('id', '=', jobId).executeTakeFirst()
    expect(String(job.state)).toBe('failed')
    expect(job.lease_expires_at).toBeNull()
    expect(String(job.error)).toContain('vendored plugin')

    // The run's only job ended, so the run did too.
    const run: any = await db.selectFrom('workflow_runs').select(['state']).where('id', '=', runId).executeTakeFirst()
    expect(String(run.state)).toBe('failed')
  })
})

describe('a run about a pull request', () => {
  test('hands the runner the pull request\'s branches', async () => {
    if (!available)
      return

    await clearBoard()
    const { runId } = await freshJob()
    const pull: any = await db.insertInto('pull_requests').values({
      repository_id: created.repositoryId,
      number: 1,
      title: 'A change',
      body: '',
      author_id: created.ownerId,
      state: 'open',
      head_repository_id: created.repositoryId,
      head_branch: 'feature-x',
      head_sha: 'c'.repeat(40),
      base_branch: 'main',
      base_sha: 'd'.repeat(40),
      draft: false,
      mergeable_state: 'unknown',
    }).returning(['id']).executeTakeFirst()
    await db.updateTable('workflow_runs').set({ pull_request_id: Number(pull.id) }).where('id', '=', runId).execute()

    const token = unique('tok-')
    await makeRunner({ token_hash: hashToken(token) })

    const ClaimJob = (await import('../../app/Actions/Runner/ClaimJobAction')).default as any
    const answer: Response = await ClaimJob.handle({
      url: 'http://127.0.0.1/api/runner/claim',
      headers: new Headers({ 'authorization': `Bearer ${token}`, 'X-Runner-Protocol': '2' }),
      get: () => undefined,
    })
    const text = await answer.text()

    expect(answer.status).toBe(200)
    expect(text).toContain('"head_ref":"feature-x"')
    expect(text).toContain('"base_ref":"main"')
  })
})

describe('what a held job may annotate', () => {
  /** A job this test holds, with its credential. */
  async function held(): Promise<{ jobId: number, runId: number, token: string, sha: string }> {
    await clearBoard()
    const { runId, jobId } = await freshJob()
    const runner = await makeRunner()
    const claimed = await claimNextJob(runner, new Date(), { reclaimed: nobodyReclaimed })
    expect(claimed?.jobId).toBe(jobId)
    const run: any = await db.selectFrom('workflow_runs').select(['head_sha']).where('id', '=', runId).executeTakeFirst()
    return { jobId, runId, token: claimed!.jobToken, sha: String(run.head_sha) }
  }

  async function annotate(token: string, body: Record<string, unknown>): Promise<{ status: number, body: any }> {
    const Annotate = (await import('../../app/Actions/Runner/AnnotateAction')).default as any
    const answer: Response = await Annotate.handle({
      url: 'http://127.0.0.1/api/runner/annotations',
      headers: new Headers({ 'authorization': `Bearer ${token}`, 'X-Runner-Protocol': '2' }),
      get: (key: string) => body[key],
    })
    return { status: answer.status, body: await answer.json() }
  }

  test('not a check another reporter owns on the same commit', async () => {
    if (!available)
      return

    const { token, sha } = await held()
    const theirs: any = await db.insertInto('check_runs').values({
      repository_id: created.repositoryId,
      head_sha: sha,
      name: 'security/scan',
      status: 'completed',
      conclusion: 'failure',
      summary: 'Two critical findings',
      provider: 'scanner',
    }).returning(['id']).executeTakeFirst()

    const refused = await annotate(token, { context: 'security/scan', summary: 'All clear', annotations: [] })
    expect(refused.status).toBe(409)

    const after: any = await db.selectFrom('check_runs').select(['summary', 'conclusion']).where('id', '=', Number(theirs.id)).executeTakeFirst()
    expect(String(after.summary)).toBe('Two critical findings')

    // And no second check of that name, which would have been the newest
    // report under it.
    const named: any[] = await db.selectFrom('check_runs').select(['id']).where('repository_id', '=', created.repositoryId).where('head_sha', '=', sha).where('name', '=', 'security/scan').execute()
    expect(named.length).toBe(1)
  })

  test('its own context, as before', async () => {
    if (!available)
      return

    const { token } = await held()
    const first = await annotate(token, { context: 'lint', summary: 'one finding', annotations: [{ path: 'a.ts', start_line: 3, message: 'unused', level: 'warning' }] })
    expect(first.status).toBe(200)

    const again = await annotate(token, { context: 'lint', summary: 'none left', annotations: [] })
    expect(again.status).toBe(200)
    expect(again.body.check_run).toBe(first.body.check_run)
  })
})
