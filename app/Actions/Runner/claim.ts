/**
 * Hand one job to one runner.
 *
 * The rules for *whether* a runner may have a job are in
 * [protocol.ts](./protocol.ts) and tested there. This is the part that touches
 * the database, and its whole job is to make sure the answer survives two
 * runners asking at the same instant.
 *
 * **The guard is in the `WHERE`, not in an `if`.** Reading a job, deciding it
 * is free, and then writing the lease is two statements with a gap in the
 * middle, and the gap is exactly long enough for another runner to do the same.
 * The update names the state it expects to find, and a claim that changed no
 * rows means somebody else got there first - which is an ordinary outcome, not
 * an error.
 */

import { db } from '@stacksjs/database'
import { announceJob, announceRunIfMoved } from '../Workflow/announce'
import { hashToken } from './authenticate'
import type { QueueFacts } from './fleet'
import { queueAccepts } from './fleet'
import { fairOrder, fleetLoad, needsFleetLoad, withinQuota } from './quota'
import { fairQueueing } from '../../../config/ci-quotas'
import type { JobFacts, RunnerFacts } from './protocol'
import { leaseUntil, MAX_LOST_ATTEMPTS, mayClaim, RECLAIM_GRACE_SECONDS, splitLabels } from './protocol'
import { raw } from 'bun-query-builder'
import { isTrue, speaksMysql } from '../Support/sql'

/**
 * A credential good for one job.
 *
 * Random rather than derived: a token computed from the job id and a secret is
 * a token an attacker can compute too, given the id and a leak of the secret,
 * and the id is not private.
 */
function mintJobToken(): string {
  return `job-${Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('hex')}`
}

export interface ClaimedJob {
  jobId: number
  runId: number
  repositoryId: number
  jobKey: string
  leaseExpiresAt: string
  /**
   * The credential for this claim, returned once and never stored in the clear.
   *
   * Everything after the claim is authenticated with this rather than with the
   * registration token, which is the credential an operator installs once and
   * never rotates. Handing the long-lived one to every call - and eventually to
   * a job environment - is what the threat model forbids.
   */
  jobToken: string
  /**
   * Whether this runner's pool refuses steps this instance did not sign.
   *
   * Told to the machine at claim rather than configured on it: an operator who
   * turns the switch on wants it to hold for every runner in the pool, not for
   * the ones whose config file somebody remembered to edit.
   */
  requireSignedSteps: boolean
  /**
   * The pool this machine is in, or null for a runner in no queue.
   *
   * Carried out of the claim because two rules are the pool's rather than the
   * job's - which plugins it permits, and what they may need - and both are
   * asked once the job is in hand.
   */
  poolId: number | null
}

/**
 * Jobs that could plausibly go to this runner, newest last.
 *
 * Deliberately a shortlist rather than one row: the label and scope rules are
 * in TypeScript, where they are tested, so the query fetches the candidates and
 * the decision stays in one place. `takeable` asks for the next page when none
 * of these is for this runner.
 */
async function candidates(runner: RunnerFacts, now: Date, limit: number, offset: number): Promise<any[]> {
  let query = db
    .selectFrom('workflow_jobs')
    .innerJoin('workflow_runs', 'workflow_runs.id', '=', 'workflow_jobs.workflow_run_id')
    .innerJoin('repositories', 'repositories.id', '=', 'workflow_runs.repository_id')
    .select([
      'workflow_jobs.id as id',
      'workflow_jobs.job_id as job_id',
      'workflow_jobs.name as name',
      'workflow_jobs.state as state',
      'workflow_jobs.runs_on as runs_on',
      'workflow_jobs.runner_id as runner_id',
      'workflow_jobs.lease_expires_at as lease_expires_at',
      'workflow_jobs.max_parallel as max_parallel',
      'workflow_jobs.settings as settings',
      'workflow_jobs.started_at as started_at',
      'workflow_jobs.queued_at as queued_at',
      'workflow_jobs.created_at as created_at',
      'workflow_jobs.attempt as attempt',
      'workflow_jobs.lost_runners as lost_runners',
      'workflow_jobs.execution_ms as execution_ms',
      'workflow_jobs.execution_started_at as execution_started_at',
      'workflow_jobs.queue_ms as queue_ms',
      'workflow_jobs.first_queue_ms as first_queue_ms',
      'workflow_runs.id as run_id',
      'workflow_runs.number as run_number',
      'workflow_runs.repository_id as repository_id',
      'repositories.owner_id as owner_id',
    ])
    /*
     * `queued` is the ordinary case; `running` is the one whose lease may have
     * lapsed, which is how work is recovered from a machine that died.
     *
     * Only a running job whose lease is already past the reclaim grace, and
     * that is decided here rather than after the limit. Every live job used to
     * come back as a candidate too, ahead of queued work of lower priority or a
     * later id, and `mayClaim` threw them away only once the fifty were in hand:
     * an instance with fifty jobs running handed a polling runner nothing while
     * the queue behind them starved. The cutoff is a Date, never input, and the
     * lease column holds the same ISO spelling, so the comparison is textual.
     */
    .whereRaw(raw(`(workflow_jobs.state = 'queued' OR (workflow_jobs.state = 'running' AND (workflow_jobs.lease_expires_at IS NULL OR workflow_jobs.lease_expires_at < '${new Date(now.getTime() - RECLAIM_GRACE_SECONDS * 1000).toISOString()}')))`))
    /*
     * Command jobs only, and this is a rule rather than an optimisation.
     *
     * A barrier, a gate and a trigger are the control plane's own work: they
     * are satisfied by their dependencies, by a person, or by starting another
     * run. Handing a gate to a machine would not be a scheduling mistake - it
     * would be the gate not existing, with a runner deciding a deployment
     * approval.
     */
    .where('workflow_jobs.kind', '=', 'command')
    /*
     * And only from a run that is actually meant to be going.
     *
     * A run held behind another in its concurrency group is `waiting`, and its
     * jobs are queued rows that nothing should take - holding the run rather
     * than every job is what keeps that one state change instead of a rule
     * spread across the graph. A `cancelling` run's jobs are on their way out
     * for the same reason: handing one to a machine now means a result arriving
     * for a run somebody already stopped.
     */
    .where('workflow_runs.state', 'in', ['queued', 'running'])

  // Narrowed in SQL where it is cheap and safe to do so. The authoritative
  // check is still `runnerReaches`, so a mistake here costs a wasted row rather
  // than a repository's source going to the wrong machine.
  //
  // Added before `orderBy` and `limit`, not after: a `where` appended to a
  // query that already carries a `LIMIT` is spliced in after it, and Postgres
  // answers "argument of AND must be type boolean, not type integer" - the
  // limit itself having become one side of the condition.
  if (runner.scopeType === 'repository' && runner.scopeId !== null)
    query = query.where('workflow_runs.repository_id', '=', runner.scopeId)

  if (runner.scopeType === 'organization' && runner.scopeId !== null)
    query = query.where('repositories.owner_id', '=', runner.scopeId)

  return query
    /*
     * Priority first, then the default branch, then age.
     *
     * `reviewos: { priority: 10 }` on a deploy is what stops it waiting behind
     * two hundred pull request checks, and the deploy is the one somebody is
     * watching. Age breaks the tie, so equal-priority work is still first in,
     * first out - a queue that reorders equal jobs is a queue where somebody's
     * build can starve.
     *
     * Between them, at equal priority, the repository's default branch goes
     * first while jobs are fresh. That branch is what deploys: with feature branches qualified on
     * the same runners, a branch's half-hour of end-to-end tests used to hold
     * every main run in the queue behind it, and production stopped moving
     * while CI was busy proving branches nobody had merged (HQ, 2026-10-19).
     * It is a tie-break, not a priority: a job that asked for more still
     * leaves first, and among branch jobs the order is still first in, first
     * out.
     *
     * And no job waits behind fresh work forever: every job gains priority
     * while it waits, and one that asked to go last starts from 0 after the
     * starvation window. See `effectivePriority`.
     */
    .orderByRaw(raw(effectivePriority(now)))
    .orderByRaw(raw(defaultBranchFirst(undefined, now)))
    .orderBy('workflow_jobs.id', 'asc')
    .limit(limit)
    .offset(offset)
    .execute()
}

/** How many queued jobs one poll reads at a time, and how many pages at most. */
export const CLAIM_PAGE = 50
const CLAIM_PAGES = 20

interface Takeable { row: any, facts: JobFacts, repository_id: number }

/**
 * The first page of the queue holding work this runner may take.
 *
 * One page used to be all a poll read. Jobs no machine here can run (a label
 * nobody has, a repository the runner's queue does not serve) stay queued and
 * gain priority as they wait, so once fifty of them had aged past fresh work
 * they were the whole page, and idle machines were told there was nothing
 * while the queue behind them starved (2026-12-22).
 */
async function takeable(runner: RunnerFacts, now: Date): Promise<{ shortlist: Takeable[], queue: QueueFacts | null }> {
  let queue: QueueFacts | null | undefined

  for (let page = 0; page < CLAIM_PAGES; page++) {
    const rows = await candidates(runner, now, CLAIM_PAGE, page * CLAIM_PAGE)

    // Most polls have no work. Check local eligibility before reading the
    // pool or counting up to 5,000 running jobs across the entire instance.
    const eligible = rows.flatMap((row) => {
      const facts = factsOf(row)
      return mayClaim(runner, facts, now).ok ? [{ row, facts, repository_id: facts.repositoryId }] : []
    })

    if (eligible.length) {
      if (queue === undefined)
        queue = await queueOf(runner.id)
      const pool = queue
      const accepted = eligible.filter(({ facts }) => queueAccepts(pool, facts.repositoryId).ok)
      if (accepted.length)
        return { shortlist: accepted, queue: pool }
    }

    if (rows.length < CLAIM_PAGE)
      break
  }

  return { shortlist: [], queue: queue ?? null }
}

/**
 * How long a job that asked to go last may be overtaken by fresh work.
 *
 * `priority: -10` means "after everything else", and on a busy repository
 * there is always something else: HQ's marketing checks never left the queue on
 * a day of pushes every few minutes, because each push queued new deploy-path
 * jobs ahead of them (2026-10-19).
 */
export const STARVATION_MINUTES = 30

/**
 * Every waiting job gains `AGING_BOOST` priority for each `AGING_MINUTES` it
 * has been claimable, for at most `AGING_STEPS` steps.
 *
 * Lifting only negative priorities left the rest to starve the same way one
 * level up. HQ's weekly screen capture (priority 5, then 10) waited a whole day
 * on a shared Mac runner while every push queued fresh priority-10 native
 * checks and priority-20 deploy jobs ahead of it (2026-11-23). With aging, a
 * job that waited an hour stands level with work that asked for 10 more, and
 * age decides between them: a deploy still jumps a fresh queue, but nothing
 * waits behind fresh work for more than (difference / 10) hours.
 */
export const AGING_MINUTES = 60
export const AGING_BOOST = 10
export const AGING_STEPS = 8

export interface AgingOptions { starvationMinutes?: number, agingMinutes?: number, boost?: number, steps?: number }

/**
 * `ORDER BY` term: the job's priority, raised by how long it has waited.
 *
 * - A job that asked to go last (below 0) competes at 0 once it has been
 *   claimable for `STARVATION_MINUTES`.
 * - Every job then gains `AGING_BOOST` per `AGING_MINUTES` of waiting, counted
 *   from 0 for a negative one, up to `AGING_STEPS` steps.
 *
 * Claimable since `queued_at`, or `created_at` for a job queued when its run
 * was made; see `claimableSince`. The cutoffs come from a Date, never from
 * input, and the steps are literal CASE branches, so no dialect needs date
 * arithmetic.
 */
export function effectivePriority(now: Date = new Date(), options: AgingOptions | number = {}): string {
  const { starvationMinutes = STARVATION_MINUTES, agingMinutes = AGING_MINUTES, boost = AGING_BOOST, steps = AGING_STEPS } = typeof options === 'number' ? { starvationMinutes: options } : options
  const waited = (minutes: number) => claimableSince(new Date(now.getTime() - minutes * 60_000))
  const floor = 'CASE WHEN workflow_jobs.priority < 0 THEN 0 ELSE workflow_jobs.priority END'
  const aged: string[] = []
  // Longest wait first: CASE takes the first branch that matches.
  for (let step = steps; step >= 1; step--) {
    // A step shorter than the starvation window must not lift a negative job early.
    const early = step * agingMinutes < starvationMinutes
    aged.push(`WHEN ${early ? 'workflow_jobs.priority >= 0 AND ' : ''}(${waited(step * agingMinutes)}) THEN ${floor} + ${step * boost}`)
  }
  return `CASE ${aged.join(' ')}${aged.length ? ' ' : ''}WHEN workflow_jobs.priority < 0 AND (${waited(starvationMinutes)}) THEN 0 ELSE workflow_jobs.priority END DESC`
}

/**
 * SQL condition: the job has been claimable since before `cutoff`.
 *
 * Shared by the starvation rule above and the queue timeout in
 * `ReclaimLapsedLeasesJob`, so "how long has this waited" has one answer.
 */
export function claimableSince(cutoff: Date): string {
  const iso = cutoff.toISOString()
  const stamp = iso.slice(0, 19).replace('T', ' ')
  return `(workflow_jobs.queued_at IS NOT NULL AND workflow_jobs.queued_at < '${iso}') OR (workflow_jobs.queued_at IS NULL AND workflow_jobs.created_at < '${stamp}')`
}

/**
 * Prefer the default branch among fresh equal-priority work. Once a job has
 * waited through the starvation window, its ref cannot keep it behind fresh
 * main work forever. Explicit priority still precedes this tie-break.
 * `||` is string concatenation everywhere but MySQL, where it is OR.
 */
export function defaultBranchFirst(mysql = speaksMysql(), now: Date = new Date(), minutes = STARVATION_MINUTES): string {
  const ref = mysql ? `CONCAT('refs/heads/', repositories.default_branch)` : `'refs/heads/' || repositories.default_branch`
  const waited = claimableSince(new Date(now.getTime() - minutes * 60_000))
  return `CASE WHEN (${waited}) THEN 0 WHEN workflow_runs.event_ref = ${ref} THEN 1 ELSE 2 END ASC`
}

/** The first queue may predate queued_at tracking; created_at is its ready time. */
function queueElapsed(row: any, now: Date): number | null {
  const value = row.queued_at ?? (row.started_at ? null : row.created_at)
  const text = String(value ?? '').trim()
  const start = value instanceof Date ? value.getTime() : !text ? Number.NaN : Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(' ', 'T')}Z`)
  return Number.isFinite(start) ? Math.max(0, now.getTime() - start) : null
}

function factsOf(row: any): JobFacts {
  return {
    id: Number(row.id),
    state: String(row.state),
    runsOn: splitLabels(row.runs_on),
    // The `agents:` query, out of the extension settings. A job that named one
    // is asking about the machine rather than about its labels.
    agents: agentsOf(row.settings),
    repositoryId: Number(row.repository_id),
    ownerId: Number(row.owner_id),
    runnerId: row.runner_id === null ? null : Number(row.runner_id),
    leaseExpiresAt: row.lease_expires_at ? String(row.lease_expires_at) : null,
  }
}

export interface ClaimOptions {
  /**
   * Which of these runners' machines the cloud took back. Tests pass their own
   * rather than asking AWS, as they do for the sweep.
   */
  reclaimed?: (runnerIds: string[]) => Promise<Set<string>>
}

/**
 * Whether the machine that held a lapsed lease was taken back by the cloud.
 *
 * Imported when it is needed rather than at the top: only a takeover asks, and
 * the answer reaches for the cloud driver, which an ordinary poll has no use
 * for. Fails towards counting the loss, as the sweep does.
 */
async function reclaimedMachine(runnerId: string, reclaimed?: ClaimOptions['reclaimed']): Promise<boolean> {
  try {
    const ask = reclaimed ?? (await import('./Autoscale/reclaimed')).reclaimedByCloud
    return (await ask([runnerId])).has(runnerId)
  }
  catch {
    return false
  }
}

/**
 * Take the first job this runner may have, or null.
 *
 * Null is the common answer - most polls find nothing - so it is not an error
 * and does not log. A runner asking every few seconds must not fill a log with
 * its own patience.
 */
export async function claimNextJob(
  runner: RunnerFacts,
  now: Date = new Date(),
  options: ClaimOptions = {},
): Promise<ClaimedJob | null> {
  const { shortlist, queue } = await takeable(runner, now)
  if (!shortlist.length)
    return null

  const load = needsFleetLoad(shortlist) ? await fleetLoad(runner.labels) : null
  const offered = load && fairQueueing() ? fairOrder(shortlist, load) : shortlist

  // An idle claim still checks for an operator stop in ClaimJobAction.
  // Check here before leasing work, after the potentially slow reads.
  if (await stopRequestedFor(runner.id))
    return null

  for (const { row, facts } of offered) {
    if (load && !withinQuota(load, facts))
      continue

    if (await overParallelLimit(row))
      continue

    /*
     * And the named limit this job shares with every other job wearing the same
     * group, in any run of any workflow here. The deploy lock.
     */
    if (await overNamedLimit(row))
      continue

    const expires = leaseUntil(now)
    const token = mintJobToken()

    /*
     * The claim itself. Conditioned on the job still being where it was when it
     * was read: either unheld, or held by a lease that has already lapsed.
     * Another runner winning the race changes the row, this matches nothing,
     * and the loop moves on to the next candidate.
     */
    const held = facts.runnerId !== null
    const queueDuration = queueElapsed(row, now)

    /*
     * Taking over a lapsed lease is a lost runner, and it counts exactly as the
     * sweep counts one.
     *
     * It used to count as nothing. The attempt stayed where it was, so the new
     * machine's log chunks - numbered from 1 again - landed on sequences the
     * dead one had already written and were dropped as repeats; and the lost
     * counter stayed where it was, so a job that kills whatever runs it was
     * handed out forever whenever a poll beat the sweep to it, which on a busy
     * fleet is most of the time. A machine the cloud took back does not count,
     * for the reason the sweep gives. At the ceiling the job is left for the
     * sweep, which fails it and says why, rather than failed a second way here.
     */
    let lost = Number(row.lost_runners ?? 0) || 0
    if (held) {
      const tookBack = await reclaimedMachine(String(facts.runnerId), options.reclaimed)
      lost += tookBack ? 0 : 1
      if (!tookBack && lost >= MAX_LOST_ATTEMPTS)
        continue
    }

    const lostClaim = new Error('The job candidate changed before claim')
    const claimed = await db.transaction(async (handle) => {
      const tx = handle as unknown as typeof db
      // Lock the parent before touching its job. Intermediate-run replacement
      // updates this same row, so it either wins before a claim, or observes
      // the committed running state and leaves this run's remaining jobs alone.
      const started = await tx.updateTable('workflow_runs')
        .set({ state: 'running', started_at: now.toISOString() })
        .where('id', '=', Number(row.run_id))
        .where('state', '=', 'queued')
        .returning(['id'])
        .executeTakeFirst()
      const active = started ?? await tx.updateTable('workflow_runs')
        .set({ state: 'running' })
        .where('id', '=', Number(row.run_id))
        .where('state', '=', 'running')
        .returning(['id'])
        .executeTakeFirst()
      if (!active)
        return null

      let update = tx
        .updateTable('workflow_jobs')
        .set({
          state: 'running',
          runner_id: String(runner.id),
          lease_expires_at: expires,
          started_at: row.started_at ?? now.toISOString(),
          // A resumed orchestrator starts another execution interval. A lease
          // recovery keeps the existing interval, since its machine was held.
          execution_ms: row.execution_ms ?? (row.started_at ? null : 0),
          execution_started_at: held ? row.execution_started_at : now.toISOString(),
          first_queue_ms: row.started_at ? row.first_queue_ms : queueDuration,
          queue_ms: held ? row.queue_ms : queueDuration === null || (row.queue_ms === null && row.started_at) ? null : Number(row.queue_ms ?? 0) + queueDuration,
          // Minted per claim, so recovering a lapsed lease invalidates the dead
          // runner's token in the same write that hands the work on.
          job_token_hash: hashToken(token),
          ...(held ? { attempt: Number(row.attempt ?? 1) + 1, lost_runners: lost } : {}),
        })
        .where('id', '=', facts.id)
        .where('attempt', '=', Number(row.attempt ?? 1))

      update = held
        // Recovering an expired lease: only if it is still the same stale holder.
        ? update.where('state', '=', 'running').where('runner_id', '=', String(facts.runnerId)).where('lease_expires_at', '=', facts.leaseExpiresAt)
        // Taking a free one: only if nobody has taken it since. `whereNull`
        // rather than `where(col, 'is', null)`, which this builder compiles into
        // a bound parameter and Postgres rejects as a syntax error.
        : update.where('state', '=', 'queued').whereNull('runner_id')

      if (!held) update = row.queued_at ? update.where('queued_at', '=', row.queued_at) : update.whereNull('queued_at')
      const result: any = await update.execute()
      if (!changedSomething(result))
        throw lostClaim // Roll back the parent transition together with this claim.
      // Keep prior ownership when a later claim changes workflow_jobs.runner_id.
      // A claim without durable ownership rolls back with the parent transition.
      await tx.insertInto('workflow_job_claims').values({
        runner_id: Number(runner.id),
        workflow_job_id: facts.id,
        repository_id: facts.repositoryId,
      }).execute()
      return { wasQueued: Boolean(started) }
    }).catch((error) => {
      if (error === lostClaim)
        return null
      throw error
    })

    if (!claimed)
      continue

    /*
     * Work started, said out loud.
     *
     * After the write, so a receiver that reads the job back sees it held. The
     * run follows the job: a run whose first job was just claimed is running,
     * and a dashboard that hears "job running" while the run still says
     * "queued" has to guess which one is stale.
     */
    const wasQueued = claimed.wasQueued

    await announceJob(facts.repositoryId, {
      id: facts.id,
      jobId: String(row.job_id),
      name: row.name ? String(row.name) : String(row.job_id),
      state: 'running',
      runId: Number(row.run_id),
      runNumber: Number(row.run_number ?? 0),
      runnerId: String(runner.id),
    })

    if (wasQueued)
      await announceRunIfMoved(facts.repositoryId, Number(row.run_id), 'queued', 'running')

    return {
      jobId: facts.id,
      runId: Number(row.run_id),
      repositoryId: facts.repositoryId,
      jobKey: String(row.job_id),
      leaseExpiresAt: expires,
      jobToken: token,
      requireSignedSteps: queue?.requireSignedSteps === true,
      poolId: queue?.poolId ?? null,
    }
  }

  return null
}

/**
 * `strategy.max-parallel`: whether this combination has to wait its turn.
 *
 * The key exists for a real constraint rather than for tidiness - a matrix of
 * twelve against one staging database, or against an API with a rate limit, is
 * a matrix that has to go three at a time - and a fleet that ignores it turns
 * that into twelve simultaneous failures nobody can reproduce.
 *
 * **Counted, not locked**, and that is a real limit worth stating: two runners
 * polling in the same instant can both see two running and both take the third
 * slot. Making it exact needs a lock held across the claim, which costs every
 * claim on the instance to make a per-matrix limit precise. The failure it
 * leaves is one extra job; the alternative is a queue that serialises on a
 * contended row.
 */
async function overParallelLimit(row: any): Promise<boolean> {
  const limit = Number(row.max_parallel ?? 0)

  if (!Number.isFinite(limit) || limit <= 0)
    return false

  const running = await db
    .selectFrom('workflow_jobs')
    .select(['id'])
    .where('workflow_run_id', '=', Number(row.run_id))
    // The other combinations of *this* job, which is what a matrix is: same
    // `job_id`, one row each.
    .where('job_id', '=', String(row.job_id))
    .where('state', 'in', ['running', 'cancelling'])
    .execute()

  return running.filter(other => Number(other.id) !== Number(row.id)).length >= limit
}

/**
 * The named limit a job shares with every other job wearing that name.
 *
 * `reviewos: { concurrency-group: production, concurrency: 1 }` - the deploy
 * lock, and the one staging environment three pipelines share. Actions'
 * `concurrency:` groups whole *runs*; this limits jobs, across every run and
 * every workflow in the repository, which is the only shape that serialises a
 * deploy when two different workflows can deploy.
 *
 * **Repository-wide, not instance-wide.** A group called `production` in one
 * repository is not the same lock as `production` in another, and making it so
 * would mean one team's deploy queue silently holding up another team's.
 *
 * `ordered` is the default and means the *oldest* waiting job in the group goes
 * next: a deploy queue that hands out whichever job was polled first lands an
 * older commit after a newer one, and the state of production then depends on
 * runner timing. `eager` skips that check for the case where the group is a
 * resource limit rather than a sequence.
 *
 * **Counted, not locked**, the same limitation as `max-parallel` above and for
 * the same reason: two runners polling in the same instant can both take the
 * last slot. Making it exact costs a lock on every claim on the instance.
 */
async function overNamedLimit(row: any): Promise<boolean> {
  const named = namedLimitOf(row.settings)

  if (!named)
    return false

  const held = await db
    .selectFrom('workflow_jobs')
    .innerJoin('workflow_runs', 'workflow_runs.id', '=', 'workflow_jobs.workflow_run_id')
    .select(['workflow_jobs.id as id', 'workflow_jobs.settings as settings'])
    .where('workflow_runs.repository_id', '=', Number(row.repository_id))
    .where('workflow_jobs.state', 'in', ['running', 'cancelling'])
    .execute()

  const running = held.filter(other =>
    Number(other.id) !== Number(row.id) && namedLimitOf(other.settings)?.group === named.group)

  if (running.length >= named.limit)
    return true

  if (named.method !== 'ordered')
    return false

  /*
   * Ordered: something older in this group is still waiting, so this one is not
   * next. Id order is dispatch order, which is push order - the property a
   * deploy queue is bought for.
   */
  const waiting = await db
    .selectFrom('workflow_jobs')
    .innerJoin('workflow_runs', 'workflow_runs.id', '=', 'workflow_jobs.workflow_run_id')
    .select(['workflow_jobs.id as id', 'workflow_jobs.settings as settings'])
    .where('workflow_runs.repository_id', '=', Number(row.repository_id))
    .where('workflow_jobs.state', '=', 'queued')
    .where('workflow_jobs.id', '<', Number(row.id))
    .execute()

  return waiting.some(other => namedLimitOf(other.settings)?.group === named.group)
}

/** A job's named limit, out of its settings column. Null when it named none. */
function namedLimitOf(settings: unknown): { group: string, limit: number, method: string } | null {
  try {
    const parsed = JSON.parse(String(settings ?? '{}'))
    const named = parsed?.concurrency

    if (!named || typeof named.group !== 'string' || !named.group)
      return null

    const limit = Number(named.limit)

    return {
      group: named.group,
      // A limit this cannot read is one, not unlimited: the safe direction for
      // a lock is fewer at a time, and a group whose limit decoded to zero
      // would otherwise let everything through.
      limit: Number.isInteger(limit) && limit > 0 ? limit : 1,
      method: named.method === 'eager' ? 'eager' : 'ordered',
    }
  }
  catch {
    return null
  }
}

/**
 * Whether an update touched a row.
 *
 * This driver answers with a plain number, which the first version of this
 * function did not handle: it looked for `numUpdatedRows` on the result, found
 * nothing on a `0`, and fell through to "assume it worked". So an update that
 * matched no rows reported success - which is the whole guard inverted. A
 * runner could extend a lease on a job it did not hold, and two runners racing
 * would both be told they had won.
 *
 * **Unknown counts as failure.** A claim that wrongly fails is visible - the
 * job stays queued and is offered again - and a claim that wrongly succeeds is
 * two machines running the same job while the control plane believes one is.
 */
function changedSomething(result: any): boolean {
  if (typeof result === 'number')
    return result > 0

  if (typeof result === 'bigint')
    return result > 0n

  const first = Array.isArray(result) ? result[0] : result
  const affected = first?.numUpdatedRows ?? first?.numAffectedRows ?? first?.rowCount

  return affected === undefined || affected === null ? false : Number(affected) > 0
}

/**
 * Extend the lease a runner already holds.
 *
 * The heartbeat. Short leases plus renewal is what makes a dead machine
 * recoverable without anybody noticing, and the alternative - a long lease -
 * means a job held by a machine that fell over is stuck for as long as it.
 */
export async function heartbeat(
  runner: RunnerFacts,
  jobId: number,
  now: Date = new Date(),
): Promise<string | null> {
  const expires = leaseUntil(now)

  const result = await db
    .updateTable('workflow_jobs')
    .set({ lease_expires_at: expires })
    .where('id', '=', jobId)
    .where('runner_id', '=', String(runner.id))
    .where('state', '=', 'running')
    .execute()

  return changedSomething(result) ? expires : null
}

/**
 * The queue a runner serves, with everything the rules need, in one read.
 *
 * Per claim rather than per candidate: a runner polling every few seconds is
 * the most frequent query on the instance, and this is three joins that answer
 * the same way for every job it is about to consider.
 */
export async function queueOf(runnerId: number): Promise<QueueFacts | null> {
  const row = await db
    .selectFrom('runners')
    .innerJoin('runner_queues', 'runner_queues.id', '=', 'runners.runner_queue_id')
    .innerJoin('runner_pools', 'runner_pools.id', '=', 'runner_queues.runner_pool_id')
    .select([
      'runner_queues.id as id',
      'runner_queues.name as name',
      'runner_queues.state as state',
      'runner_queues.paused_reason as paused_reason',
      'runner_pools.id as pool_id',
      'runner_pools.name as pool_name',
      'runner_pools.require_signed_steps as require_signed_steps',
    ])
    .where('runners.id', '=', runnerId)
    .executeTakeFirst()

  if (!row)
    return null

  const permitted = await db
    .selectFrom('runner_pool_repositories')
    .select(['repository_id'])
    .where('runner_pool_id', '=', Number(row.pool_id))
    .execute()

  return {
    id: Number(row.id),
    name: String(row.name),
    state: String(row.state),
    poolId: Number(row.pool_id),
    poolName: String(row.pool_name),
    requireSignedSteps: isTrue(row.require_signed_steps) || row.require_signed_steps === 1,
    pausedReason: row.paused_reason ? String(row.paused_reason) : null,
    repositoryIds: permitted.map(entry => Number(entry.repository_id)),
  }
}

/**
 * Whether an operator has asked this machine to stop.
 *
 * Read on every claim, which is the only moment the instance can tell a runner
 * anything: it is somebody else's machine, possibly behind a firewall, and
 * there is no connection to send a signal down.
 */
export async function stopRequestedFor(runnerId: number): Promise<string | null> {
  const row = await db
    .selectFrom('runners')
    .select(['stop_requested'])
    .where('id', '=', runnerId)
    .executeTakeFirst()

  return row?.stop_requested ? String(row.stop_requested) : null
}

/** A job's `agents:` query, out of the settings column. */
function agentsOf(settings: unknown): string[] {
  try {
    const parsed = JSON.parse(String(settings ?? '{}'))

    return Array.isArray(parsed?.agents) ? parsed.agents.map(String) : []
  }
  catch {
    /*
     * Unreadable settings mean no selector, which lets the job run anywhere
     * its labels allow. The alternative - refusing every machine - would take
     * a job offline over a column nobody can read, and the labels are still a
     * real constraint.
     */
    return []
  }
}
