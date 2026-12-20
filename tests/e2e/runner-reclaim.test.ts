// Work that comes back when a runner stops talking.
//
// The case is a machine that died: it cannot report, cannot heartbeat, and
// cannot be asked. Until this sweep existed the only thing that freed its job
// was another runner happening to poll - which is exactly what does not happen
// on the instance where it matters, the one whose fleet is busy elsewhere.
//
// Both directions are tested, and the second is the one that would do damage:
// the sweep must never take work from a machine that is still alive.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { CANCEL_GRACE_SECONDS } from '../../app/Jobs/ReclaimLapsedLeasesJob'
import { leaseUntil, RECLAIM_GRACE_SECONDS } from '../../app/Actions/Runner/protocol'
import { dispatchPush } from '../../app/Actions/Workflow/dispatch'
import { syncWorkflowFile } from '../../app/Actions/Workflow/sync'

const created = { ownerId: 0, repositoryId: 0, handle: '', name: '' }

let available = false
let db: any = null
let sweep: any = null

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

async function freshRun(headSha: string): Promise<number> {
  const result = await dispatchPush({
    repositoryId: created.repositoryId,
    event: { ref: 'refs/heads/main' },
    headSha,
  })

  return result.created[0]!
}

async function buildJob(runId: number): Promise<any> {
  return db
    .selectFrom('workflow_jobs')
    .select(['id', 'state', 'runner_id', 'lease_expires_at', 'attempt', 'lost_runners', 'condition_reason', 'error'])
    .where('workflow_run_id', '=', runId)
    .where('job_id', '=', 'build')
    .executeTakeFirst()
}

/** Hold a job as a runner would, with a lease that is live or long gone. */
async function hold(jobId: number, runnerId: string, expiresAt: string): Promise<void> {
  await db
    .updateTable('workflow_jobs')
    .set({ state: 'running', runner_id: runnerId, lease_expires_at: expiresAt })
    .where('id', '=', jobId)
    .execute()
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    await injectGlobalAutoImports()
    db = (globalThis as any).db
    await db.selectFrom('users').select(['id']).limit(1).execute()

    sweep = (await import('../../app/Jobs/ReclaimLapsedLeasesJob')).default

    created.handle = unique('rcm')
    const owner: any = await db
      .insertInto('users')
      .values({ name: 'Reclaim', email: `${created.handle}@example.com`, handle: created.handle, password: 'x' })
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
        description: 'created by the lease reclaim end to end test',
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
    console.warn(`[runner-reclaim] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 120_000)

afterAll(async () => {
  try {
    if (created.repositoryId)
      await db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute()
    if (created.ownerId)
      await db.deleteFrom('users').where('id', '=', created.ownerId).execute()
  }
  catch { /* the next run uses fresh names */ }
})

describe('a runner that stopped talking', () => {
  test('has its job returned to the queue', async () => {
    if (!available)
      return

    const runId = await freshRun('b'.repeat(40))
    const job = await buildJob(runId)

    await hold(Number(job.id), '9001', leaseUntil(new Date(Date.now() - 600_000), 0))

    await sweep.handle({})

    const after = await buildJob(runId)
    expect(after.state).toBe('queued')
    expect(after.runner_id).toBeNull()
    expect(after.lease_expires_at).toBeNull()
  })

  /*
   * Requeued rather than failed. A lapsed lease means the control plane stopped
   * hearing from a runner, not that the work failed - it may even have
   * succeeded with the report lost on the way back. Failing it would report a
   * verdict nobody reached.
   */
  test('and the token minted for its steps stops working', async () => {
    if (!available)
      return

    // The step token a checkout and a push use. Clearing the runner's own
    // credential left this one live for the job's whole timeout, on a machine
    // nobody can vouch for any more.
    const runId = await freshRun('a7'.repeat(20))
    const job = await buildJob(runId)
    const name = `Run ${runId}, job ${Number(job.id)}`
    await db.insertInto('access_tokens').values({
      user_id: created.ownerId,
      name,
      prefix: `rcl${runId}`.slice(0, 12),
      token_hash: `reclaim-test-${runId}-${Number(job.id)}`,
      selection: 'all',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    }).execute()

    try {
      await hold(Number(job.id), '9002', leaseUntil(new Date(Date.now() - 600_000), 0))
      await sweep.handle({})

      const token: any = await db.selectFrom('access_tokens').select(['revoked_at']).where('name', '=', name).executeTakeFirst()
      expect(token?.revoked_at).toBeTruthy()
    }
    finally {
      await db.deleteFrom('access_tokens').where('name', '=', name).execute()
    }
  })

  test('and is not marked failed on its behalf', async () => {
    if (!available)
      return

    const runId = await freshRun('c'.repeat(40))
    const job = await buildJob(runId)

    await hold(Number(job.id), '9002', leaseUntil(new Date(Date.now() - 600_000), 0))
    await sweep.handle({})

    const run: any = await db
      .selectFrom('workflow_runs')
      .select(['state', 'finished_at'])
      .where('id', '=', runId)
      .executeTakeFirst()

    expect(run.state).toBe('queued')
    expect(run.finished_at).toBeNull()
  })

  // A running job with no lease at all is a row that lost its holder. Skipping
  // it would leave the one case that cannot recover itself.
  test('a job held with no lease at all is reclaimed too', async () => {
    if (!available)
      return

    const runId = await freshRun('d'.repeat(40))
    const job = await buildJob(runId)

    await db
      .updateTable('workflow_jobs')
      .set({ state: 'running', runner_id: '9003', lease_expires_at: null })
      .where('id', '=', Number(job.id))
      .execute()

    await sweep.handle({})

    expect((await buildJob(runId)).state).toBe('queued')
  })
})

describe('a runner that is still alive', () => {
  /*
   * The direction that would do damage. Taking work from a machine that is
   * mid-build gives two runners the same job, and the control plane believing
   * one of them.
   */
  test('keeps its job', async () => {
    if (!available)
      return

    const runId = await freshRun('e'.repeat(40))
    const job = await buildJob(runId)

    await hold(Number(job.id), '9004', leaseUntil(new Date()))

    await sweep.handle({})

    const after = await buildJob(runId)
    expect(after.state).toBe('running')
    expect(String(after.runner_id)).toBe('9004')
  })

  /*
   * Nor from one whose lease lapsed a moment ago. It may only have been cut
   * off, with its steps still running until its own clock runs out; requeuing
   * at the first instant of the lapse is how the next attempt of HQ job 7011
   * started while the first one's PostgreSQL was still running (2026-11-01).
   */
  test('keeps its job through the grace after a lapse', async () => {
    if (!available)
      return

    const runId = await freshRun('9'.repeat(40))
    const job = await buildJob(runId)

    await hold(Number(job.id), '9006', leaseUntil(new Date(Date.now() - 10_000), 0))

    await sweep.handle({})

    const after = await buildJob(runId)
    expect(after.state).toBe('running')
    expect(String(after.runner_id)).toBe('9006')

    // And past the grace it is given back as before.
    await hold(Number(job.id), '9006', leaseUntil(new Date(Date.now() - (RECLAIM_GRACE_SECONDS + 5) * 1000), 0))
    await sweep.handle({})
    expect((await buildJob(runId)).state).toBe('queued')
  })

  test('and a sweep with nothing to do reports nothing', async () => {
    if (!available)
      return

    const result: any = await sweep.handle({})

    expect(result.ok).toBe(true)
  })
})

describe('a run that already finished', () => {
  // A late lease expiring underneath a finished run must not reopen it.
  test('is not reopened by the sweep', async () => {
    if (!available)
      return

    const runId = await freshRun('f'.repeat(40))
    const job = await buildJob(runId)

    await hold(Number(job.id), '9005', leaseUntil(new Date(Date.now() - 600_000), 0))
    await db.updateTable('workflow_runs').set({ state: 'succeeded' }).where('id', '=', runId).execute()

    await sweep.handle({})

    const run: any = await db.selectFrom('workflow_runs').select(['state']).where('id', '=', runId).executeTakeFirst()
    expect(run.state).toBe('succeeded')
  })
})

describe('a cancellation nobody acknowledged', () => {
  /*
   * A sha nobody else in this file used.
   *
   * `dispatchPush` deduplicates a run by its commit, correctly - a re-push of
   * the same commits is not a second run - so reusing a sha from a describe
   * above returns nothing created and the test reads a job that is not there.
   */
  const sha = (tag: string) => `${tag}`.repeat(4).padEnd(40, '9')

  /** The state cancelling leaves a running job in, with the lease revoked when. */
  async function askedToStop(jobId: number, revokedAt: Date): Promise<void> {
    await db
      .updateTable('workflow_jobs')
      .set({ state: 'cancelling', runner_id: 'runner-going', lease_expires_at: revokedAt.toISOString() })
      .where('id', '=', jobId)
      .execute()
  }

  async function runState(runId: number): Promise<string> {
    const row: any = await db.selectFrom('workflow_runs').select(['state']).where('id', '=', runId).executeTakeFirst()
    return String(row?.state ?? '')
  }

  /*
   * The hole this closes. Cancelling a run leaves its running jobs in
   * `cancelling` - asked to stop, not known to have - and revokes their leases,
   * so the machine cannot report even if it wanted to. Without a sweep the run
   * never reaches a terminal state, and a pull request's checks stay open on
   * work that stopped minutes ago.
   */
  test('is ended for it once the grace period has passed', async () => {
    if (!available)
      return

    const runId = await freshRun(sha('1'))
    const job = await buildJob(runId)

    await db.updateTable('workflow_runs').set({ state: 'cancelling' }).where('id', '=', runId).execute()
    await askedToStop(Number(job.id), new Date(Date.now() - (CANCEL_GRACE_SECONDS + 30) * 1000))

    await sweep.handle()

    expect(String((await buildJob(runId)).state)).toBe('cancelled')
    // And the run with it: a terminal job list is what makes a run terminal.
    expect(await runState(runId)).toBe('cancelled')
  })

  /*
   * Cooperative first. A runner mid-step gets its turn to stop and say so, and
   * forcing it the moment the request lands would be the control plane telling
   * somebody their build ended while it is still running and still costing
   * them.
   */
  test('but not before it, while the runner still might', async () => {
    if (!available)
      return

    const runId = await freshRun(sha('2'))
    const job = await buildJob(runId)

    await db.updateTable('workflow_runs').set({ state: 'cancelling' }).where('id', '=', runId).execute()
    await askedToStop(Number(job.id), new Date(Date.now() - 5000))

    await sweep.handle()

    expect(String((await buildJob(runId)).state)).toBe('cancelling')
    expect(await runState(runId)).toBe('cancelling')
  })

  test('and a job asked to stop is never handed to somebody else', async () => {
    if (!available)
      return

    // The reclaim half returns lapsed work to the queue, which for a job that
    // was cancelled would mean a second machine running what somebody stopped.
    const runId = await freshRun(sha('3'))
    const job = await buildJob(runId)

    await db.updateTable('workflow_runs').set({ state: 'cancelling' }).where('id', '=', runId).execute()
    await askedToStop(Number(job.id), new Date(Date.now() - 5000))

    await sweep.handle()

    expect(String((await buildJob(runId)).state)).not.toBe('queued')
  })

  /*
   * A run moved to `cancelling` with work no runner ever took. Its queued jobs
   * are not handed out and nothing will report on them, so without this the
   * run stayed `cancelling` for good: holding its concurrency group, and its
   * commit's status pending upstream (HQ's run 261, 2026-10-18).
   */
  test('a cancelling run whose jobs no runner took is finished, not left waiting', async () => {
    if (!available)
      return

    const runId = await freshRun(sha('6'))
    const job = await buildJob(runId)
    expect(String(job.state)).toBe('queued')

    await db.updateTable('workflow_runs').set({ state: 'cancelling' }).where('id', '=', runId).execute()

    await sweep.handle()

    expect(String((await buildJob(runId)).state)).toBe('cancelled')
    expect(await runState(runId)).toBe('cancelled')
  })

  test('a job with no lease recorded at all is ended rather than waited on', async () => {
    if (!available)
      return

    const runId = await freshRun(sha('4'))
    const job = await buildJob(runId)

    await db.updateTable('workflow_runs').set({ state: 'cancelling' }).where('id', '=', runId).execute()
    await db
      .updateTable('workflow_jobs')
      .set({ state: 'cancelling', runner_id: 'runner-gone', lease_expires_at: null })
      .where('id', '=', Number(job.id))
      .execute()

    await sweep.handle()

    // Waiting on a clock that does not exist is waiting forever.
    expect(String((await buildJob(runId)).state)).toBe('cancelled')
  })

  test('and a job that finished in the meantime keeps what it reported', async () => {
    if (!available)
      return

    const runId = await freshRun(sha('5'))
    const job = await buildJob(runId)

    await db.updateTable('workflow_runs').set({ state: 'cancelling' }).where('id', '=', runId).execute()
    await db
      .updateTable('workflow_jobs')
      .set({ state: 'succeeded', runner_id: 'runner-fast', lease_expires_at: new Date(Date.now() - 600_000).toISOString() })
      .where('id', '=', Number(job.id))
      .execute()

    await sweep.handle()

    // The work really did happen. Overwriting it with `cancelled` would be the
    // control plane inventing an outcome nobody reached.
    expect(String((await buildJob(runId)).state)).toBe('succeeded')
  })
})

/*
 * The counter this loop never had.
 *
 * Every lapsed lease used to put the job straight back in the queue, with
 * nothing counting - so a job that kills the machine it runs on (out of memory,
 * out of disk, a kernel it does not like) was handed to every runner in the
 * fleet in turn, for as long as the fleet existed. Recovery is right; recovery
 * without a limit is one job taking down a fleet one machine at a time.
 */
describe('a job that keeps losing its runner', () => {
  test('is retried a few times and then failed, saying which it was', async () => {
    if (!available)
      return

    const runId = await freshRun('f1'.repeat(20))

    for (let round = 1; round <= 3; round++) {
      const job = await buildJob(runId)

      await hold(Number(job.id), `900${round}`, leaseUntil(new Date(Date.now() - 600_000), 0))
      await sweep.handle({})
    }

    const after = await buildJob(runId)

    /*
     * Failed rather than requeued a fourth time, and the reason points at the
     * job rather than at the machines: three different runners went quiet on
     * the same work, which is not three unlucky machines.
     */
    expect(after.state).toBe('failed')
    expect(Number(after.attempt)).toBe(3)
    expect(String(after.condition_reason)).toContain('stopped responding')
  }, 60_000)

  test('while two unlucky machines do not fail somebody else\'s build', async () => {
    if (!available)
      return

    const runId = await freshRun('f2'.repeat(20))

    for (let round = 1; round <= 2; round++) {
      const job = await buildJob(runId)

      await hold(Number(job.id), `910${round}`, leaseUntil(new Date(Date.now() - 600_000), 0))
      await sweep.handle({})
    }

    const after = await buildJob(runId)

    expect(after.state).toBe('queued')
    expect(Number(after.attempt)).toBe(3)
  }, 60_000)
})

describe('a machine the cloud took back', () => {
  test('is not counted against the job, however many there are', async () => {
    if (!available)
      return

    const runId = await freshRun('f3'.repeat(20))

    // Four reclaimed spot instances in a row: more than the limit, and every
    // one of them AWS's doing rather than the job's.
    for (let round = 1; round <= 4; round++) {
      const job = await buildJob(runId)
      const runner = `920${round}`

      await hold(Number(job.id), runner, leaseUntil(new Date(Date.now() - 600_000), 0))
      await sweep.handle({ reclaimed: async (ids: string[]) => new Set(ids.filter(id => id === runner)) })
    }

    const after = await buildJob(runId)

    expect(after.state).toBe('queued')
    expect(Number(after.lost_runners)).toBe(0)
    expect(Number(after.attempt)).toBe(5)
  }, 60_000)

  test('while a machine that simply went quiet still counts', async () => {
    if (!available)
      return

    const runId = await freshRun('f4'.repeat(20))

    for (let round = 1; round <= 3; round++) {
      const job = await buildJob(runId)
      const runner = `930${round}`

      await hold(Number(job.id), runner, leaseUntil(new Date(Date.now() - 600_000), 0))
      // The second machine was reclaimed; the other two were not.
      await sweep.handle({ reclaimed: async () => new Set(round === 2 ? [runner] : []) })
    }

    const after = await buildJob(runId)

    expect(after.state).toBe('queued')
    expect(Number(after.lost_runners)).toBe(2)
  }, 60_000)

  test('and asking the cloud failing counts the machine as before', async () => {
    if (!available)
      return

    const runId = await freshRun('f5'.repeat(20))
    const job = await buildJob(runId)

    await hold(Number(job.id), '9401', leaseUntil(new Date(Date.now() - 600_000), 0))
    await sweep.handle({ reclaimed: async () => { throw new Error('throttled') } })

    expect(Number((await buildJob(runId)).lost_runners)).toBe(1)
  }, 60_000)
})

describe('a re-run job that loses its runner', () => {
  test('counts this attempt\'s machines, not its attempt number', async () => {
    if (!available)
      return

    const runId = await freshRun('f6'.repeat(20))
    const first = await buildJob(runId)

    // What a re-run leaves: attempt 2, nothing lost yet. The sweep used to read
    // the attempt number, and failed such a job after two lost machines.
    await db.updateTable('workflow_jobs').set({ attempt: 2, lost_runners: 0 }).where('id', '=', Number(first.id)).execute()

    for (let round = 1; round <= 2; round++) {
      const job = await buildJob(runId)

      await hold(Number(job.id), `950${round}`, leaseUntil(new Date(Date.now() - 600_000), 0))
      await sweep.handle({ reclaimed: async () => new Set() })
    }

    const after = await buildJob(runId)

    expect(after.state).toBe('queued')
    expect(Number(after.lost_runners)).toBe(2)
  }, 60_000)
})

describe('a job no runner ever takes', () => {
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()

  async function queuedSince(jobId: number, at: string): Promise<void> {
    await db.updateTable('workflow_jobs').set({ state: 'queued', queued_at: at }).where('id', '=', jobId).execute()
  }

  test('is cancelled after the queue timeout, saying why, and its run settles', async () => {
    if (!available)
      return

    const runId = await freshRun('e1'.repeat(20))
    const job = await buildJob(runId)
    await queuedSince(Number(job.id), hoursAgo(25))

    await sweep.handle({})

    const after = await buildJob(runId)
    expect(after.state).toBe('cancelled')
    expect(String(after.condition_reason)).toContain('No runner took this job within 24 hours')
    // And as its error, which is what the run page and `reviewos logs` show.
    expect(String(after.error)).toContain('No runner with labels [')
    expect(String(after.error)).toContain('picked this job up within 24 hours')

    // The run is terminal, so its concurrency group is free and the status it
    // reports upstream stops being pending.
    const run: any = await db.selectFrom('workflow_runs').select(['state']).where('id', '=', runId).executeTakeFirst()
    expect(run.state).toBe('cancelled')
  })

  test('counts from when it was queued, falling back to when it was made', async () => {
    if (!available)
      return

    const runId = await freshRun('e2'.repeat(20))
    const job = await buildJob(runId)
    const made = hoursAgo(25).slice(0, 19).replace('T', ' ')
    await db.updateTable('workflow_jobs').set({ queued_at: null, created_at: made }).where('id', '=', Number(job.id)).execute()

    await sweep.handle({})

    expect((await buildJob(runId)).state).toBe('cancelled')
  })

  test('but a job that has waited less than that stays in line', async () => {
    if (!available)
      return

    const runId = await freshRun('e3'.repeat(20))
    const job = await buildJob(runId)
    await queuedSince(Number(job.id), hoursAgo(23))

    await sweep.handle({})

    expect((await buildJob(runId)).state).toBe('queued')
  })

  test('and a run waiting on a person, not a machine, is left alone', async () => {
    if (!available)
      return

    const runId = await freshRun('e4'.repeat(20))
    const job = await buildJob(runId)
    await queuedSince(Number(job.id), hoursAgo(25))
    await db.updateTable('workflow_runs').set({ state: 'waiting' }).where('id', '=', runId).execute()

    await sweep.handle({})

    expect((await buildJob(runId)).state).toBe('queued')
  })
})
