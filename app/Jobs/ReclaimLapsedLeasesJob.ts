import { Job } from '@stacksjs/queue'
import { db } from '@stacksjs/database'
import { rowsChanged as changed } from '../Actions/Support/sql'
import { settleRun } from '../Actions/Workflow/settle'
import { revokeJobTokens } from '../Actions/Workflow/jobToken'
import { announceRunIfMoved } from '../Actions/Workflow/announce'
import { claimableSince } from '../Actions/Runner/claim'
import { unclaimedError } from '../Actions/Workflow/impossible'
import { splitLabels } from '../Actions/Runner/protocol'
import { leaseIsReclaimable, MAX_LOST_ATTEMPTS } from '../Actions/Runner/protocol'
import { queueTimeoutHours } from '../../config/ci-quotas'
import { reclaimedByCloud } from '../Actions/Runner/Autoscale/reclaimed'
import { raw } from 'bun-query-builder'

/**
 * How long a runner is given to acknowledge a cancellation before it is made
 * for it.
 *
 * Cancellation is cooperative first: the work is on a machine this instance
 * does not control, and declaring it stopped before it has is a screen telling
 * somebody their build ended while it is still running and still costing them.
 * But a run that waits forever for an acknowledgement that is never coming is
 * worse - it holds a pull request's checks open on work that stopped minutes
 * ago, and it never reaches a terminal state.
 *
 * Two lease periods. Long enough that a runner mid-step gets its turn to say
 * so, short enough that nobody is watching a spinner for a build that has been
 * dead since before they opened the page.
 */
export const CANCEL_GRACE_SECONDS = 120

/**
 * Give back the work of runners that stopped talking.
 *
 * A lease lapsing is what frees a job from a machine that died - the machine
 * cannot say so, which is the whole reason leases exist. Until this job existed
 * that only happened when another runner *happened to ask* for work, so a
 * repository whose only runner crashed had a job stuck in `running` with nobody
 * coming to notice.
 *
 * Two reasons that is worse than it sounds. The run never reaches a terminal
 * state, so a pull request's checks stay pending on a machine that is gone; and
 * a fleet that is busy elsewhere never polls the queue that holds it, so the
 * failure is quietest exactly when the instance is most loaded.
 *
 * **Returned to `queued`, not failed.** A lapsed lease means the control plane
 * stopped hearing from a runner, which is not the same as the work having
 * failed - the job may even have succeeded, with the report lost on the way
 * back. Requeuing risks running it twice; failing it reports a verdict nobody
 * reached. At-least-once is the promise the protocol already makes, so the
 * first is the one that keeps it.
 */
export default new Job({
  name: 'ReclaimLapsedLeasesJob',
  description: 'Return jobs whose runner stopped heartbeating to the queue',
  queue: 'default',
  tries: 1,

  /**
   * `reclaimed` answers which runners' machines the cloud took back; tests pass
   * their own rather than asking AWS.
   */
  async handle(payload?: { reclaimed?: (runnerIds: string[]) => Promise<Set<string>> }) {
    const now = new Date()

    // Done first, and separately: a job asked to stop is not a job to hand to
    // somebody else, and reclaiming it would put cancelled work back in the
    // queue for a second machine to run.
    const forced = await forceStalledCancellations(now) + await finishUnclaimedCancellations(now)

    // And before the reclaim, because a job that ran out of time is not one to
    // give back to the queue: requeuing it would start the same overrun again
    // on a different machine.
    const timedOut = await stopOverrunJobs(now)

    // Work nobody took is ended before the reclaim below puts more back in the
    // queue, so a job requeued this pass starts its wait from now.
    const unclaimed = await cancelUnclaimedJobs(now)

    const lapsed = await db
      .selectFrom('workflow_jobs')
      .select(['id', 'workflow_run_id', 'runner_id', 'lease_expires_at', 'attempt', 'lost_runners'])
      .where('state', '=', 'running')
      // Anything held with no lease at all is lapsed by definition: a running
      // job without one is a row that lost its holder, and leaving it out would
      // make the one unrecoverable case the one this job is for.
      .execute()

    // Lapsed, and past the grace a cut-off runner gets to stop its own
    // processes: requeuing sooner is how one job ends up running twice.
    const expired = lapsed.filter(job => leaseIsReclaimable({ leaseExpiresAt: job.lease_expires_at ? String(job.lease_expires_at) : null }, now))

    if (expired.length === 0)
      return { ok: true, reclaimed: 0, cancelled: forced, timedOut, unclaimed }

    const runs = new Set<number>()

    // Asked once for the whole sweep, and only about machines that went quiet.
    const holders = expired.map(job => String(job.runner_id ?? '')).filter(Boolean)
    const reclaimed = holders.length > 0
      ? await (payload?.reclaimed ?? reclaimedByCloud)(holders).catch(() => new Set<string>())
      : new Set<string>()

    for (const job of expired) {
      const attempt = Number(job.attempt ?? 1)
      /*
       * A machine the cloud took back is not one the job lost. A spot instance
       * reclaimed four minutes into setup said nothing about the job, and on a
       * day Spot is short it happens to every machine in turn - three of them
       * failed HQ's api-e2e as "failing its machine" while the jobs themselves
       * were fine. Those go back to the queue without counting.
       */
      const tookBack = reclaimed.has(String(job.runner_id ?? ''))
      const lost = Number(job.lost_runners ?? 0) + (tookBack ? 0 : 1)

      /*
       * A job whose runner keeps dying is failed rather than requeued forever.
       *
       * This loop had no counter at all: every lapsed lease put the job back
       * in the queue, so a job that kills the machine it runs on - out of
       * memory, out of disk, a kernel it does not like - was handed to every
       * runner in the fleet in turn, for as long as the fleet existed. The
       * attempt column bounds it, and the failure says what happened rather
       * than reading as an ordinary one.
       */
      if (!tookBack && lost >= MAX_LOST_ATTEMPTS) {
        const ended = await db
          .updateTable('workflow_jobs')
          .set({
            state: 'failed',
            finished_at: now.toISOString(),
            runner_id: null,
            lease_expires_at: null,
            job_token_hash: null,
            lost_runners: lost,
            condition_reason: `Handed to ${lost} runners and each stopped responding. This job is failing its machine rather than failing on it.`,
          })
          .where('id', '=', Number(job.id))
          .where('state', '=', 'running')
          .where('runner_id', '=', String(job.runner_id))
          .execute()

        if (changed(ended)) {
          runs.add(Number(job.workflow_run_id))
          await revokeJobTokens(Number(job.workflow_run_id), Number(job.id), now)
        }

        continue
      }

      const result = await db
        .updateTable('workflow_jobs')
        // The dead runner's credential goes with its lease. If it comes back
        // it authenticates as nothing, which is the honest answer - the work is
        // somebody else's now.
        .set({
          state: 'queued',
          runner_id: null,
          lease_expires_at: null,
          job_token_hash: null,
          attempt: attempt + 1,
          lost_runners: lost,
          // Reclaimed work waits for a machine from now, not from whenever the
          // lost runner first took it.
          queued_at: new Date().toISOString(),
        })
        .where('id', '=', Number(job.id))
        // Guarded on the state and the holder it was read at, so a runner that
        // heartbeated between the read and the write keeps its job. The sweep
        // must never take work from a machine that is alive.
        .where('state', '=', 'running')
        .where('runner_id', '=', String(job.runner_id))
        .execute()

      /*
       * The job's repository token goes with the lease too.
       *
       * Clearing `job_token_hash` took the dead runner's runner credential,
       * but the token minted for its steps - the one a checkout and a push
       * use - stayed live until it expired, for as long as the job's timeout.
       * A machine that went quiet is not one whose disk anybody can vouch
       * for. The next claim mints a fresh token for whoever takes the work.
       */
      if (changed(result)) {
        runs.add(Number(job.workflow_run_id))
        await revokeJobTokens(Number(job.workflow_run_id), Number(job.id), now)
      }
    }

    // A run whose only job went back to the queue is queued again rather than
    // running, and the screen should say so.
    for (const runId of runs)
      await settle(runId)

    return { ok: true, reclaimed: runs.size > 0 ? expired.length : 0, cancelled: forced, timedOut, unclaimed }
  },
})

/**
 * The instance ceiling on how long a job may run.
 *
 * Actions' six hours, used when a workflow does not say. It is not an opinion
 * about how long a job should take - it exists so that nothing runs *forever*,
 * which is the failure a lease alone cannot catch: a runner that is alive and
 * heartbeating about a step that hangs will hold its job until somebody
 * notices, and nobody notices until the pull request is a day old.
 */
export const DEFAULT_JOB_TIMEOUT_MINUTES = 360

/**
 * How many machines may lose a job before the job is the suspect. Defined with
 * the lease rules, because a claim taking over a lapsed lease counts against
 * the same number this sweep does.
 */
export { MAX_LOST_ATTEMPTS }

/**
 * Stop the jobs that ran past their `timeout-minutes`.
 *
 * The control plane's half of a timeout the runner also enforces. Both halves
 * are needed and they fail differently: the runner knows *which step* the time
 * went into and can say so, and this one is what happens when the runner is the
 * thing that is stuck.
 *
 * `cancelling` rather than `failed`, for the same reason cancellation is
 * cooperative everywhere else - the work is on a machine this instance does not
 * control, and a job declared over while it is still running is a screen
 * telling somebody something untrue. The lease is revoked in the same write, so
 * the runner cannot report over the decision, and the grace path above turns it
 * into `cancelled` when nobody acknowledges.
 */
async function stopOverrunJobs(now: Date): Promise<number> {
  const running = await db
    .selectFrom('workflow_jobs')
    .select(['id', 'workflow_run_id', 'job_id', 'name', 'attempt', 'started_at', 'execution_started_at', 'timeout_minutes'])
    .where('state', '=', 'running')
    .execute()

  const overrun = running.filter((job) => {
    // The first start is retained for history after a lease is reclaimed.
    // The current claim starts the clock for the work the runner is doing now.
    const executionStart = job.execution_started_at ?? job.started_at
    const started = executionStart ? Date.parse(String(executionStart)) : Number.NaN

    /*
     * A running job with no start time is left alone rather than stopped.
     *
     * There is no clock to judge it by, and guessing "it must have been a
     * while" would end somebody's build on no evidence. The lease sweep below
     * still catches it if its runner has gone.
     */
    if (!Number.isFinite(started))
      return false

    const minutes = Number(job.timeout_minutes ?? DEFAULT_JOB_TIMEOUT_MINUTES)
    const allowed = Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_JOB_TIMEOUT_MINUTES

    return now.getTime() - started >= allowed * 60_000
  })

  if (overrun.length === 0)
    return 0

  const runs = new Set<number>()
  let count = 0

  for (const job of overrun) {
    const update = db
      .updateTable('workflow_jobs')
      .set({
        state: 'cancelling',
        lease_expires_at: now.toISOString(),
        condition_reason: `This job ran past its ${Number(job.timeout_minutes ?? DEFAULT_JOB_TIMEOUT_MINUTES)}-minute timeout.`,
      })
      .where('id', '=', Number(job.id))
      // A finished job or a new execution interval can win after this read.
      .where('state', '=', 'running')
      .where('attempt', '=', Number(job.attempt ?? 1))
    const result = await (job.execution_started_at == null
      ? update.whereNull('execution_started_at')
      : update.where('execution_started_at', '=', job.execution_started_at)).execute()

    if (changed(result)) {
      count += 1
      runs.add(Number(job.workflow_run_id))

      /*
       * Said on the run as well, when nothing else has been.
       *
       * The run ends `cancelled` because of this, and a cancelled run with no
       * reason reads as somebody having cancelled it - HQ's `api-e2e` timing
       * out at 40 minutes was taken for a concurrency group cancelling the
       * wrong run (2026-11-08). A reason somebody already gave (a person's
       * cancellation, a supersede) is kept.
       */
      await db
        .updateTable('workflow_runs')
        .set({ conclusion_reason: `Job \`${String(job.name || job.job_id)}\` ran past its ${Number(job.timeout_minutes ?? DEFAULT_JOB_TIMEOUT_MINUTES)}-minute timeout.` })
        .where('id', '=', Number(job.workflow_run_id))
        .whereNull('conclusion_reason')
        .execute()
    }
  }

  for (const runId of runs)
    await settle(runId)

  return count
}

/**
 * Cancel the jobs no runner took within the queue timeout.
 *
 * A job whose labels match no machine that is online, or whose only machine is
 * held for other work, is never claimed - and until this existed it was never
 * anything else either. The run stayed `queued` or `running`, holding its
 * concurrency group, and the commit status it reports upstream stayed pending
 * for as long as anybody cared to look (HQ's native QA job, waiting on a Mac
 * that only ever runs builds, 2026-10-20).
 *
 * `cancelled`, as Actions does for a self-hosted job queued past 24 hours: the
 * work did not fail, it never started, and the reason on the job says which.
 * Only jobs a claim could hand out count - a run held in its concurrency group
 * or waiting on an approval is waiting on a person, not a machine. The clock is
 * the one the claim orders by, so a job a lost runner gave back waits from the
 * moment it was requeued.
 */
async function cancelUnclaimedJobs(now: Date): Promise<number> {
  const hours = queueTimeoutHours()
  if (hours <= 0)
    return 0

  const cutoff = new Date(now.getTime() - hours * 3_600_000)
  const waiting = await db
    .selectFrom('workflow_jobs')
    .innerJoin('workflow_runs', 'workflow_runs.id', '=', 'workflow_jobs.workflow_run_id')
    .select(['workflow_jobs.id as id', 'workflow_jobs.workflow_run_id as run_id', 'workflow_jobs.runs_on as runs_on'])
    .where('workflow_jobs.state', '=', 'queued')
    .where('workflow_runs.state', 'in', ['queued', 'running'])
    .whereRaw(raw(`(${claimableSince(cutoff)})`))
    .execute()

  if (waiting.length === 0)
    return 0

  const runs = new Set<number>()
  let count = 0
  const limit = Number.isInteger(hours) ? `${hours} hour${hours === 1 ? '' : 's'}` : `${hours} hours`

  for (const job of waiting) {
    const result = await db
      .updateTable('workflow_jobs')
      .set({
        state: 'cancelled',
        finished_at: now.toISOString(),
        condition_reason: `No runner took this job within ${limit}. Check that a runner with matching labels is online and not held for other work.`,
        // And as its error, which the failures list and `reviewos logs` read.
        error: `${unclaimedError(splitLabels(String(job.runs_on ?? '')), limit)} Check that a runner with matching labels is online and not held for other work.`,
      })
      .where('id', '=', Number(job.id))
      // A claim that won between the read and the write keeps its job.
      .where('state', '=', 'queued')
      .execute()

    if (changed(result)) {
      count += 1
      runs.add(Number(job.run_id))
    }
  }

  for (const runId of runs)
    await settle(runId)

  return count
}

/**
 * End the jobs nobody acknowledged stopping.
 *
 * The forceful half of a cooperative cancellation. `CancelWorkflowRun` revokes
 * every lease at the moment of the request and leaves the running jobs in
 * `cancelling`, which is the honest state: asked to stop, not known to have.
 * Something has to close that, or the run sits there and the pull request waits
 * on it forever.
 *
 * **The clock is the revoked lease**, which cancelling set to the moment it was
 * requested. That saves a column whose only content would be the same instant,
 * and a column that can disagree with the lease is one that eventually does.
 *
 * A job that came back and said `cancelled` in the meantime is already terminal
 * and is not here; one that finished successfully between the request and now
 * is terminal too, and keeping that result is deliberate - the work really did
 * happen, and overwriting it would be the control plane inventing an outcome.
 */
async function forceStalledCancellations(now: Date): Promise<number> {
  const stalled = await db
    .selectFrom('workflow_jobs')
    .select(['id', 'workflow_run_id', 'lease_expires_at'])
    .where('state', '=', 'cancelling')
    .execute()

  const due = stalled.filter((job) => {
    const at = job.lease_expires_at ? Date.parse(String(job.lease_expires_at)) : Number.NaN

    // No lease recorded at all: nothing is going to acknowledge it, and waiting
    // on a clock that does not exist is waiting forever.
    if (!Number.isFinite(at))
      return true

    return now.getTime() - at >= CANCEL_GRACE_SECONDS * 1000
  })

  if (due.length === 0)
    return 0

  const runs = new Set<number>()
  let count = 0

  for (const job of due) {
    const result = await db
      .updateTable('workflow_jobs')
      .set({ state: 'cancelled', finished_at: now.toISOString(), job_token_hash: null })
      .where('id', '=', Number(job.id))
      // Guarded on `cancelling`, so a runner that acknowledged - or finished -
      // between the read and the write keeps the outcome it reported.
      .where('state', '=', 'cancelling')
      .execute()

    if (changed(result)) {
      count += 1
      runs.add(Number(job.workflow_run_id))
    }
  }

  for (const runId of runs)
    await settle(runId)

  return count
}

/**
 * Finish runs stuck in `cancelling` with work no runner ever took.
 *
 * A run is cancelled in two halves: its queued jobs end `cancelled` at once,
 * and its running ones are told and acknowledge. A run moved to `cancelling`
 * without the first half (a superseded run before the dispatch did both)
 * kept `queued` jobs that no claim hands out and no runner will report on, so
 * nothing ever settled it: it sat in `cancelling`, holding its concurrency
 * group, with its commit's status pending upstream. Ending those jobs and
 * settling the run is the half that was missing; the run's running jobs, if
 * any, are left to `forceStalledCancellations`.
 */
async function finishUnclaimedCancellations(now: Date): Promise<number> {
  const stranded = await db
    .selectFrom('workflow_jobs')
    .innerJoin('workflow_runs', 'workflow_runs.id', '=', 'workflow_jobs.workflow_run_id')
    .select(['workflow_jobs.id as id', 'workflow_jobs.workflow_run_id as run_id'])
    .where('workflow_runs.state', '=', 'cancelling')
    .where('workflow_jobs.state', 'in', ['queued', 'blocked'])
    .execute()

  if (stranded.length === 0)
    return 0

  const runs = new Set<number>()
  let count = 0
  for (const job of stranded) {
    const result = await db
      .updateTable('workflow_jobs')
      .set({ state: 'cancelled', finished_at: now.toISOString() })
      .where('id', '=', Number(job.id))
      // A claim that won between the read and the write keeps its job.
      .where('state', 'in', ['queued', 'blocked'])
      .execute()

    if (changed(result)) {
      count += 1
      runs.add(Number(job.run_id))
    }
  }

  for (const runId of runs)
    await settle(runId)

  return count
}

/** This driver answers with a plain number; see `Runner/claim.ts`. */

/**
 * Move the run on, and say so.
 *
 * The same settler a report uses, which is the point of it being shared: a job
 * this sweep cancelled unblocks and skips exactly what a job a runner reported
 * would, and until it did, a force-cancelled job left its dependants in
 * `blocked` and the run never finished at all.
 */
async function settle(runId: number): Promise<void> {
  const run = await db
    .selectFrom('workflow_runs')
    .select(['state', 'repository_id'])
    .where('id', '=', runId)
    .executeTakeFirst()

  if (!run)
    return

  const from = String(run.state ?? '')
  const next = await settleRun(runId)

  if (!from || from === next)
    return

  /*
   * The sweep is the one mover nobody is watching for.
   *
   * Every other transition happens because somebody asked - a claim, a report,
   * a cancellation - and whoever asked hears the answer. This one happens
   * because a machine stopped talking or a grace period ran out, so the event
   * is the *only* way anything downstream finds out.
   */
  await announceRunIfMoved(Number(run.repository_id), runId, from, next)
}
