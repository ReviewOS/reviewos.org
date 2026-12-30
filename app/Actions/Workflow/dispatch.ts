/**
 * Turn a push into runs.
 *
 * Reads the versions a repository has, asks [the trigger
 * rules](./triggers.ts) which of them care, and writes a run and its jobs for
 * each. Nothing is executed and nothing is handed to a runner: the jobs land in
 * `blocked` or `queued`, and what picks them up is the execution plane, which
 * by [the threat model](../../../docs/ci-threat-model.md) is not this instance
 * unless an operator has provided one.
 *
 * **A redelivered event must not produce a second run.** The unique index on
 * (version, ref, head, event) is what enforces that, rather than a
 * check-then-insert: two deliveries arriving at once would both pass a check
 * and both insert. The insert is attempted and a collision is read as "somebody
 * else already made this run", which is the correct outcome either way.
 *
 * That index deliberately excludes `workflow_dispatch`. A manual run is not a
 * delivery - there is nothing to have arrived twice - and somebody pressing
 * "run workflow" a second time means a second run.
 */

import { db } from '@stacksjs/database'
import { repositoryPath } from '../Git/storage'
import { preparePlugins } from '../Plugin/prepare'
import { policyLevels } from '../Plugin/store'
import { setting } from '../../Ops/settings'
import { branchDecision, skipDecision } from './stepAttributes'
import type { Combination, MatrixAdjustment } from './matrix'
import { isOrchestratorJob } from './program'
import { adjustmentFor } from './matrix'
import type { ConcurrencyContext } from './concurrency'
import { cancelsInProgress, fillGroup, resolveGroup } from './concurrency'
import { readRunnerMap, translateRunsOn, workflowAllowed } from '../Mirror/runnerMap'
import type { RunnerMap, Translation } from '../Mirror/runnerMap'
import { compareCommits, gitDirOf, lazyGitDir } from './commitOrder'
import { resolveDispatchRef } from '../Git/dispatchRef'
import { globMatches } from './triggers'
import { shouldRun } from './expression'
import type { SubjectEventName } from './triggers'
import { subjectStartsRun } from './triggers'
import { callScope, MAX_CALL_DEPTH, resolveCall, secretsPolicy } from './reusable'
import type { PullRequestEvent, PushEvent } from './triggers'
import { pullRequestStartsRun, pushStartsRun } from './triggers'
import { repositoryDispatchStartsRun, workflowRunStartsRun } from './triggers'
import { forkApprovalFacts, forkApprovalVerdict } from './forkApproval'
import { withRedeliveryKey } from './redelivery'
import { ownerVersionsFor } from './ownerWorkflows'
import { isNotFalse, isTrue } from '../Support/sql'
import { rescue } from '@stacksjs/error-handling'
import { isUniqueViolation } from '../Support/unique'

/**
 * A database handle: the pooled one, or a transaction's.
 *
 * Every function that writes part of a run's graph takes one, and takes it as
 * its first argument rather than reaching for the module's `db`. That is what
 * makes the atomicity below checkable by reading: a write that used the pooled
 * handle inside the transaction would land on a different connection, see none
 * of the uncommitted rows, and fail its foreign key against a job that is not
 * committed yet. Passing it explicitly, with no default, means the compiler
 * asks the question at every call site rather than leaving it to whoever reads
 * this next.
 *
 * Reads of already-committed rows - a version's jobs, a called workflow, an
 * owner's handle - are safe on either handle. They still take this one, because
 * "which of the two is this" is not a question worth asking per statement.
 */
type Executor = typeof db

export interface DispatchResult {
  /** Runs created by this delivery, not runs that exist. */
  created: number[]
  /** Versions that matched but already had a run for this push. */
  duplicates: number
  /** Why each version did not run, for the interface and for support. */
  skipped: Array<{ versionId: number, reason: string }>
}

/**
 * Every column the trigger rules read off a version.
 *
 * Named once because two queries answer "which versions could this event
 * start" - the repository's own and the owner's that cover it - and a column
 * present in one list and missing from the other is a filter that silently does
 * nothing for half the workflows on the instance. That is the failure this
 * phase keeps producing, and a shared list is the cheapest way not to produce
 * it again.
 */
const VERSION_COLUMNS = [

      'workflow_versions.id as id',
      'workflow_versions.workflow_id as workflow_id',
      'workflow_versions.on_push as on_push',
      'workflow_versions.push_branches as push_branches',
      // The negative filters travel with the positive ones: a version selected
      // without them is one whose `paths-ignore` silently does nothing, which
      // is the failure this product names Gitea for elsewhere.
      'workflow_versions.push_branches_ignore as push_branches_ignore',
      'workflow_versions.push_tags_ignore as push_tags_ignore',
      'workflow_versions.push_paths_ignore as push_paths_ignore',
      'workflow_versions.on_pull_request as on_pull_request',
      'workflow_versions.on_pull_request_target as on_pull_request_target',
      'workflow_versions.pull_request_branches as pull_request_branches',
      'workflow_versions.pull_request_paths as pull_request_paths',
      'workflow_versions.pull_request_branches_ignore as pull_request_branches_ignore',
      'workflow_versions.pull_request_paths_ignore as pull_request_paths_ignore',
      'workflow_versions.pull_request_types as pull_request_types',
      'workflow_versions.on_issues as on_issues',
      'workflow_versions.issue_types as issue_types',
      'workflow_versions.on_issue_comment as on_issue_comment',
      'workflow_versions.issue_comment_types as issue_comment_types',
      'workflow_versions.on_release as on_release',
      'workflow_versions.release_types as release_types',
      // Started by a program, and started by another workflow finishing. Both
      // were stored on every version and read by nothing.
      'workflow_versions.on_repository_dispatch as on_repository_dispatch',
      'workflow_versions.repository_dispatch_types as repository_dispatch_types',
      'workflow_versions.on_workflow_run as on_workflow_run',
      'workflow_versions.workflow_run_workflows as workflow_run_workflows',
      'workflow_versions.workflow_run_types as workflow_run_types',
      'workflow_versions.workflow_run_branches as workflow_run_branches',
      'workflow_versions.concurrency_group as concurrency_group',
      'workflow_versions.cancel_in_progress as cancel_in_progress',
      'workflow_versions.cancel_in_progress_expression as cancel_in_progress_expression',
      'workflow_versions.intermediate as intermediate',
      // The workflow's name, for `${{ github.workflow }}` in a group.
      'workflows.name as workflow_name',
      'workflows.path as workflow_path',
      'workflow_versions.push_tags as push_tags',
      'workflow_versions.push_paths as push_paths',
      'workflow_versions.source_sha as source_sha',
] as const

/** The latest version of each active workflow that could run in a repository. */
async function currentVersions(repositoryId: number): Promise<any[]> {
  /*
   * The repository's own, and the owner's that cover it.
   *
   * Both, in one list, because everything downstream must treat them the same:
   * the trigger filters, the dispatch, the run rows, the restart. An
   * organization's licence check is a workflow that happens to live somewhere
   * else, and a second code path for it would be a second place for the trigger
   * rules to be subtly wrong.
   *
   * The owner's go last, so a repository's own workflow with the same name is
   * the one `newestPerWorkflow` keeps first - they are different workflow rows
   * either way, so both run; the order only decides what a reader sees first.
   */
  const own = await ownVersions(repositoryId)
  const owners = await ownerVersionsFor(repositoryId, VERSION_COLUMNS)

  /*
   * A CI mirror's `workflows:`: the upstream's workflows its events start here.
   * The others stay registered, and `workflow_dispatch` - which does not come
   * through here - still starts them by hand.
   */
  const allowed = await mirrorWorkflowPaths(repositoryId)
  const started = allowed ? own.filter(row => workflowAllowed(allowed, String(row.workflow_path ?? ''))) : own

  return [...started, ...owners]
}

/** A CI mirror's workflow allowlist as stored, or null when every workflow runs. */
export async function mirrorWorkflowPaths(repositoryId: number): Promise<string | null> {
  const mirror: any = await rescue(() => db
    .selectFrom('repository_mirrors')
    .select(['run_workflows', 'workflow_paths'])
    .where('repository_id', '=', repositoryId)
    .executeTakeFirst(), null)

  const stored = String(mirror?.workflow_paths ?? '').trim()

  return mirror && isTrue(mirror.run_workflows) && stored ? stored : null
}

/** The versions of the workflows this repository carries itself. */
async function ownVersions(repositoryId: number): Promise<any[]> {
  return db
    .selectFrom('workflow_versions')
    // Four arguments, with the operator: the three-argument form this query
    // builder does not have fails at runtime rather than at typecheck.
    .innerJoin('workflows', 'workflows.id', '=', 'workflow_versions.workflow_id')
    .select(VERSION_COLUMNS as any)
    .where('workflows.repository_id', '=', repositoryId)
    .where('workflows.state', '=', 'active')
    // Newest first, then one per workflow below: a workflow edited twice in one
    // push has two versions and only the last one is current.
    .orderBy('workflow_versions.id', 'desc')
    .execute()
}

function newestPerWorkflow(rows: readonly any[]): any[] {
  const seen = new Set<number>()
  const newest: any[] = []

  for (const row of rows) {
    const workflowId = Number(row.workflow_id)
    if (seen.has(workflowId))
      continue

    seen.add(workflowId)
    newest.push(row)
  }

  return newest
}

/**
 * The next run number for a repository.
 *
 * Per repository rather than per workflow or per instance, because "run 42" is
 * how somebody refers to one out loud and a number that restarts per workflow
 * makes two runs called 42 in the same conversation.
 *
 * Read then written, which can collide under two simultaneous pushes. The
 * collision is not silent - the insert fails and the caller sees it - and the
 * alternative is a sequence per repository, which is a row nobody else needs.
 * Worth revisiting when runs are frequent enough for it to matter.
 */
async function nextNumber(client: Executor, repositoryId: number): Promise<number> {
  const row = await client
    .selectFrom('workflow_runs')
    .select(['number'])
    .where('repository_id', '=', repositoryId)
    .orderBy('number', 'desc')
    .limit(1)
    .executeTakeFirst()

  return Number(row?.number ?? 0) + 1
}

export interface DispatchInput {
  repositoryId: number
  event: PushEvent
  /** The commit the push left on the ref. */
  headSha: string
  /** Who pushed, when that is known. */
  actorId?: number | null
}

/**
 * Create the runs a push should start.
 *
 * Every version is considered and every refusal is returned rather than
 * dropped. A run that did not happen leaves nothing on screen, so the reason is
 * the only thing that can ever explain it.
 */
export async function dispatchPush(input: DispatchInput): Promise<DispatchResult> {
  const result: DispatchResult = { created: [], duplicates: 0, skipped: [] }

  const versions = newestPerWorkflow(await currentVersions(input.repositoryId))

  for (const version of versions) {
    const decision = pushStartsRun(version, input.event)

    if (!decision.run) {
      result.skipped.push({ versionId: Number(version.id), reason: decision.reason })
      continue
    }

    const created = await createRun(input, version)

    if (created === null)
      result.duplicates++
    else
      result.created.push(created)
  }

  return result
}

/**
 * The commit a run with no push behind it checks out, and the ref it is
 * recorded against.
 *
 * An issue, a release, a `repository_dispatch` and a `workflow_run` all start a
 * run against a branch or a tag rather than a commit, so the commit is that
 * ref's head *now*. These runs used to take the version's `source_sha`, which
 * is the commit where the workflow file last changed: a workflow untouched for
 * a month checked out month-old code for every issue opened today, and a
 * release built whatever the tree held when somebody last edited `ci.yml`.
 * `workflow_dispatch` and the scheduler already resolve the ref this way.
 *
 * The candidates are tried in order, so a release asks for its tag first and
 * falls back to the default branch. Null when none of them resolves, which is
 * a repository not on this node or an empty one; the caller falls back to the
 * version's own commit, which is a real commit of this repository and the
 * only one left to name.
 */
async function eventHead(repositoryId: number, candidates: readonly string[]): Promise<{ ref: string, sha: string } | null> {
  const gitDir = await gitDirOf(db, repositoryId).catch(() => null)

  if (!gitDir)
    return null

  for (const candidate of candidates) {
    const target = await resolveDispatchRef(gitDir, candidate).catch(() => null)

    if (target?.ok)
      return { ref: target.ref, sha: target.sha }
  }

  return null
}

export interface SubjectDispatchInput {
  repositoryId: number
  /** `issues`, `issue_comment` or `release`. */
  event: SubjectEventName
  /** `opened`, `created`, `published`, ... */
  activity: string
  /** The subject's number or tag, for the ref this run is recorded against. */
  subject: string
  /** Who did it, when that is known. */
  actorId?: number | null
}

/**
 * Create the runs an issue, comment or release should start.
 *
 * These are the two things people automate first - label a new issue, publish
 * on a release - and this instance already emitted the events for years of
 * roadmap before anything read them for CI.
 *
 * Runs are recorded against the repository's default branch, and the workflow
 * is the registered one: nothing about an issue is a tree, so there is no
 * question of which commit supplied the definition. That also means these runs
 * are trusted - the code and the workflow are both the repository's own.
 */
export async function dispatchSubject(input: SubjectDispatchInput): Promise<DispatchResult> {
  const result: DispatchResult = { created: [], duplicates: 0, skipped: [] }

  const repository = await db
    .selectFrom('repositories')
    .select(['id', 'default_branch'])
    .where('id', '=', input.repositoryId)
    .executeTakeFirst()

  if (!repository)
    return result

  const versions = newestPerWorkflow(await currentVersions(input.repositoryId))
  const branch = `refs/heads/${repository.default_branch || 'main'}`

  /*
   * A release runs against its tag, as Actions' does: `github.ref` is
   * `refs/tags/v1.2.0` and the checkout is the tagged commit, which is the
   * whole point of building on a release. Everything else is the default
   * branch's head.
   */
  const head = versions.length > 0
    ? await eventHead(input.repositoryId, input.event === 'release' ? [`refs/tags/${input.subject}`, branch] : [branch])
    : null
  const ref = head?.ref ?? branch

  for (const version of versions) {
    const decision = subjectStartsRun(version, input.event, input.activity)

    if (!decision.run) {
      if (!decision.reason.includes('does not trigger'))
        result.skipped.push({ versionId: Number(version.id), reason: decision.reason })

      continue
    }

    const sha = head?.sha ?? String(version.source_sha ?? '')

    const context: ConcurrencyContext = {
      workflow: String(version.workflow_name || version.workflow_path || ''),
      eventName: input.event,
      ref,
      sha,
    }

    const group = resolveGroup(version.concurrency_group, context)

    try {
      const runId = await createRunWithGraph({
        values: withRedeliveryKey({
          workflow_version_id: Number(version.id),
          repository_id: input.repositoryId,
          state: 'queued',
          event: input.event,
          /*
           * The subject in the ref, so two issues do not look like one run
           * redelivered. The redelivery key covers version, ref, head and
           * event, and every issue event in a repository shares a head.
           */
          event_ref: `${ref}#${input.event}/${input.subject}/${input.activity}`,
          head_sha: sha,
          definition_sha: String(version.source_sha || sha),
          trusted: true,
          actor_id: input.actorId ?? null,
          concurrency_group: group,
        }),
        versionId: Number(version.id),
        context,
      })

      result.created.push(runId)
    }
    catch (error) {
      if (isDuplicate(error))
        result.duplicates++
      else
        throw error
    }
  }

  return result
}

export interface RepositoryDispatchInput {
  /** The caller's own id for the request, carried onto every run this starts. */
  requestId?: string | null
  repositoryId: number
  /** What the caller called it: `deploy-staging`, `dependency-updated`. */
  eventType: string
  /** Whatever the caller sent with it, verbatim, for `github.event.client_payload`. */
  clientPayload?: Record<string, unknown> | null
  actorId?: number | null
}

/**
 * Create the runs a `repository_dispatch` should start.
 *
 * The trigger for everything that happens somewhere else: an external
 * deployment pipeline saying it finished, a package index saying a dependency
 * moved, a nightly job on somebody's laptop. Actions has it, this instance
 * recorded it as recognised-but-inert, and a workflow that named it never ran.
 *
 * Recorded against the default branch and trusted, like the issue triggers: the
 * definition is the registered one and the caller supplied no code, only a
 * name and a payload.
 */
export async function dispatchRepositoryDispatch(input: RepositoryDispatchInput): Promise<DispatchResult> {
  const result: DispatchResult = { created: [], duplicates: 0, skipped: [] }

  const repository = await db
    .selectFrom('repositories')
    .select(['id', 'default_branch'])
    .where('id', '=', input.repositoryId)
    .executeTakeFirst()

  if (!repository)
    return result

  const versions = newestPerWorkflow(await currentVersions(input.repositoryId))
  const branch = `refs/heads/${repository.default_branch || 'main'}`
  // The default branch's head now, not the commit the workflow was last edited in.
  const head = versions.length > 0 ? await eventHead(input.repositoryId, [branch]) : null
  const ref = head?.ref ?? branch
  const payload = input.clientPayload && typeof input.clientPayload === 'object' ? input.clientPayload : null

  for (const version of versions) {
    const decision = repositoryDispatchStartsRun(version, input.eventType)

    if (!decision.run) {
      if (!decision.reason.includes('does not trigger'))
        result.skipped.push({ versionId: Number(version.id), reason: decision.reason })

      continue
    }

    const sha = head?.sha ?? String(version.source_sha ?? '')

    const context: ConcurrencyContext = {
      workflow: String(version.workflow_name || version.workflow_path || ''),
      eventName: 'repository_dispatch',
      ref,
      sha,
    }

    const group = resolveGroup(version.concurrency_group, context)

    try {
      const runId = await createRunWithGraph({
        values: withRedeliveryKey({
          workflow_version_id: Number(version.id),
          repository_id: input.repositoryId,
          state: 'queued',
          event: 'repository_dispatch',
          /*
           * The event type and the clock in the ref.
           *
           * The redelivery key covers version, ref, head and event, and a
           * program calling this twice for two different things means two runs
           * - the same call for the same thing twice usually does as well,
           * because a caller retrying is a caller that did not hear the first
           * answer.
           */
          event_ref: `${ref}#repository_dispatch/${input.eventType}/${Date.now()}`,
          head_sha: sha,
          definition_sha: String(version.source_sha || sha),
          trusted: true,
          actor_id: input.actorId ?? null,
          concurrency_group: group,
          // Handed to the job as `github.event.client_payload`, which is the
          // whole reason a caller sends one.
          dispatch_inputs: payload ? JSON.stringify({ client_payload: payload, event_type: input.eventType }) : null,
          // The caller's own id for the request, so every run this one call
          // started is findable from their log rather than from a timestamp.
          request_id: input.requestId ?? null,
        }),
        versionId: Number(version.id),
        context,
      })

      result.created.push(runId)
    }
    catch (error) {
      if (isDuplicate(error))
        result.duplicates++
      else
        throw error
    }
  }

  return result
}

/**
 * Create the runs a finished run should start.
 *
 * `workflow_run` exists rather than being expressed with `needs:` because of
 * trust: the second workflow can be one a fork's pull request may not touch, so
 * a build produced by an untrusted run is published by something the fork could
 * not edit. That only holds if the second run is judged on its own terms, which
 * is why it is recorded **trusted** and against the default branch - it is the
 * repository's own workflow, started by this instance.
 *
 * **A `workflow_run` run does not start another one.** Actions bounds the same
 * loop with a depth limit; refusing outright is simpler to explain and there is
 * no honest use for the second hop that `needs:` does not already cover.
 */
export async function dispatchWorkflowRun(input: {
  runId: number
  /** `completed` or `requested`. */
  activity?: string
}): Promise<DispatchResult> {
  const result: DispatchResult = { created: [], duplicates: 0, skipped: [] }
  const activity = input.activity ?? 'completed'

  const finished = await db
    .selectFrom('workflow_runs')
    .innerJoin('workflow_versions', 'workflow_versions.id', '=', 'workflow_runs.workflow_version_id')
    .innerJoin('workflows', 'workflows.id', '=', 'workflow_versions.workflow_id')
    .select([
      'workflow_runs.id as id',
      'workflow_runs.repository_id as repository_id',
      'workflow_runs.event as event',
      'workflow_runs.event_ref as event_ref',
      'workflow_runs.number as number',
      'workflow_runs.state as state',
      'workflow_runs.conclusion_reason as conclusion_reason',
      'workflows.name as workflow_name',
      'workflows.path as workflow_path',
    ])
    .where('workflow_runs.id', '=', input.runId)
    .executeTakeFirst()

  if (!finished)
    return result

  if (String(finished.event) === 'workflow_run')
    return result

  const repository = await db
    .selectFrom('repositories')
    .select(['id', 'default_branch'])
    .where('id', '=', Number(finished.repository_id))
    .executeTakeFirst()

  if (!repository)
    return result

  const versions = newestPerWorkflow(await currentVersions(Number(finished.repository_id)))
  const branch = `refs/heads/${repository.default_branch || 'main'}`
  // Actions runs `workflow_run` on the default branch's head, the same as the
  // other events with no commit of their own.
  const head = versions.length > 0 ? await eventHead(Number(finished.repository_id), [branch]) : null
  const ref = head?.ref ?? branch

  const triggering = {
    workflow: String(finished.workflow_name || finished.workflow_path || ''),
    activity,
    ref: String(finished.event_ref ?? ref).split('#')[0] ?? ref,
  }

  for (const version of versions) {
    const decision = workflowRunStartsRun(version, triggering)

    if (!decision.run) {
      if (!decision.reason.includes('does not trigger'))
        result.skipped.push({ versionId: Number(version.id), reason: decision.reason })

      continue
    }

    const sha = head?.sha ?? String(version.source_sha ?? '')

    const context: ConcurrencyContext = {
      workflow: String(version.workflow_name || version.workflow_path || ''),
      eventName: 'workflow_run',
      ref,
      sha,
    }

    const group = resolveGroup(version.concurrency_group, context)

    try {
      const runId = await createRunWithGraph({
        values: withRedeliveryKey({
          workflow_version_id: Number(version.id),
          repository_id: Number(finished.repository_id),
          state: 'queued',
          event: 'workflow_run',
          // The run that started this one, so two finishes of the same
          // workflow are two runs rather than one redelivered.
          event_ref: `${ref}#workflow_run/${finished.id}/${activity}`,
          head_sha: sha,
          definition_sha: String(version.source_sha || sha),
          trusted: true,
          concurrency_group: group,
          dispatch_inputs: JSON.stringify({
            workflow_run: {
              id: Number(finished.id),
              name: triggering.workflow,
              run_number: Number(finished.number ?? 0),
              /*
               * The run's state is its conclusion here: there is no separate
               * column, and inventing one for this payload would be a second
               * answer to "how did it go" that could disagree with the first.
               */
              conclusion: String(finished.state ?? ''),
              event: String(finished.event ?? ''),
            },
          }),
        }),
        versionId: Number(version.id),
        context,
      })

      result.created.push(runId)
    }
    catch (error) {
      if (isDuplicate(error))
        result.duplicates++
      else
        throw error
    }
  }

  return result
}

export interface PullRequestDispatchInput {
  repositoryId: number
  event: PullRequestEvent
  /** The pull request's head commit: the code that will be tested. */
  headSha: string
  /** The ref the run is recorded against, `refs/pull/12/head`. */
  ref: string
  /** The pull request's number, for a concurrency group that names it. */
  number?: number | null
  /**
   * The pull request's row, so the run can be joined back to it.
   *
   * Without it a job's `github.head_ref`, `github.base_ref` and
   * `github.event.pull_request` were empty, and every fork run cached into one
   * shared `fork/unknown` scope rather than one per pull request.
   */
  pullRequestId?: number | null
  /** Who opened or updated it, when that is known. */
  actorId?: number | null
}

/**
 * Create the runs a pull request event should start.
 *
 * **The definition comes from the base branch, never from the head.** That is
 * the first line of the fork policy in the threat model, and it is not a
 * precaution: a pull request that supplied its own workflow could write one
 * that prints the instance's secrets, and every other control in this codebase
 * would be decoration. `currentVersions` reads what the repository has, which
 * is what the base branch's last push registered - the head's own files are
 * never parsed into a version by this path.
 *
 * A run from a fork is recorded `trusted: false` and stays that way for its
 * whole life. Elevating one is a separate, human, per-run act; approximating it
 * here would be the same mistake in a smaller font.
 */
export async function dispatchPullRequest(input: PullRequestDispatchInput): Promise<DispatchResult> {
  const result: DispatchResult = { created: [], duplicates: 0, skipped: [] }

  const versions = newestPerWorkflow(await currentVersions(input.repositoryId))

  for (const version of versions) {
    /*
     * `pull_request` and `pull_request_target` are asked separately because a
     * workflow may name either or both. The trigger changes which definition
     * is selected; it does not override the fork boundary below. A fork event
     * remains untrusted whichever spelling started it.
     */
    for (const target of [false, true]) {
      const decision = pullRequestStartsRun(version, input.event, { target })

      if (!decision.run) {
        // Only the form the workflow actually asked for is worth reporting.
        // "does not trigger on pull_request_target" for every workflow in the
        // repository is noise that buries the one real reason.
        if (!decision.reason.includes('does not trigger'))
          result.skipped.push({ versionId: Number(version.id), reason: decision.reason })

        continue
      }

      const created = await createPullRequestRun(input, version, target)

      if (created === null)
        result.duplicates++
      else
        result.created.push(created)
    }
  }

  return result
}

/** One pull request run, or null when this delivery already produced it. */
async function createPullRequestRun(
  input: PullRequestDispatchInput,
  version: any,
  target: boolean,
): Promise<number | null> {
  const context: ConcurrencyContext = {
    workflow: String(version.workflow_name || version.workflow_path || ''),
    eventName: target ? 'pull_request_target' : 'pull_request',
    ref: input.ref,
    sha: input.headSha,
    headRef: input.event.headBranch ?? '',
    baseRef: input.event.baseBranch,
    number: input.number ?? null,
    changed: input.event.changed ?? [],
  }

  const group = resolveGroup(version.concurrency_group, context)

  /*
   * Whether a person has to say yes before this runs.
   *
   * The fork policy's last clause, enforced here because this is the only
   * dispatch path that can produce an untrusted run. A held run is `waiting`
   * rather than `queued`, which is what keeps it away from the claim: a machine
   * asking for work never sees it, so there is no second place to get this
   * right.
   */
  const trusted = !input.event.fromFork
  const approval = forkApprovalVerdict(await forkApprovalFacts({
    repositoryId: input.repositoryId,
    actorId: input.actorId ?? null,
    trusted,
  }))

  try {
    const runId = await createRunWithGraph({
      values: withRedeliveryKey({
        workflow_version_id: Number(version.id),
        repository_id: input.repositoryId,
        state: approval.required ? 'waiting' : 'queued',
        approval_state: approval.required ? 'required' : 'not-required',
        conclusion_reason: approval.required ? approval.reason : null,
        event: target ? 'pull_request_target' : 'pull_request',
        /*
         * Closing and reopening carry the activity in the ref, the way the
         * subject events carry theirs. The redelivery key is the version, the
         * ref, the head and the event, and a pull request closed or reopened
         * at the commit it was opened at would otherwise read as the opening
         * run delivered twice and start nothing.
         */
        event_ref: ['closed', 'reopened'].includes(input.event.activity) ? `${input.ref}#${input.event.activity}` : input.ref,
        head_sha: input.headSha,
        pull_request_id: input.pullRequestId ?? null,
        // What the pull request changes, which arrives on the event. Read off
        // the input itself, where nothing ever put it, this was always empty
        // and `github.changed_files` answered `[]` for every pull request.
        changed_paths: changedPathsColumn(input.event.changed),
        /*
         * The two commits, kept apart.
         *
         * For a push they are the same. For a pull request they are not: the
         * head is the code under test and `definition_sha` is the commit the
         * workflow came from, which is on the base branch. A reader has to be
         * able to see which commit supplied the instructions.
         */
        definition_sha: String(version.source_sha ?? input.headSha),
        /*
         * A fork's pull request is untrusted for its whole life. Its own
         * branch, from somebody with write access, is not - the code and the
         * workflow are both from this repository.
         *
         * `pull_request_target` still uses the base branch's definition, but a
         * trusted definition does not make the code it checks out trusted.
         * This runner checks out `head_sha`, and for a fork that is the fork's
         * code. Marking the run trusted would hand that code repository secrets
         * and a write-scoped identity solely because the workflow used the
         * trigger behind most published CI secret-theft write-ups.
         */
        trusted,
        actor_id: input.actorId ?? null,
        concurrency_group: group,
      }),
      versionId: Number(version.id),
      context,
    })

    /*
     * A held run's jobs are `blocked` with the reason on them, not `queued`.
     *
     * The run being `waiting` is what keeps a machine from taking them, so this
     * is about the person reading the screen: a list of queued jobs under a run
     * nothing will claim is somebody investigating their runners for an hour.
     */
    if (approval.required) {
      await db
        .updateTable('workflow_jobs')
        .set({ state: 'blocked', condition_reason: approval.reason })
        .where('workflow_run_id', '=', runId)
        .where('state', '=', 'queued')
        .execute()

      /*
       * And said out loud, because this is the wait that costs the most to miss.
       *
       * A fork's pull request that nobody approves sits with its checks pending
       * forever, and the contributor cannot do anything about it - the person
       * who can is somebody with write access who has no reason to be looking
       * at that pull request yet.
       */
      const { announceActionRequiredFor } = await import('./announce')

      await announceActionRequiredFor(input.repositoryId, runId, 'approval').catch(() => null)
    }

    return runId
  }
  catch (error) {
    if (isDuplicate(error))
      return null

    throw error
  }
}

/**
 * One run, or null when this delivery has already produced it.
 *
 * A push to the repository's own branch is trusted: the code and the workflow
 * are both from the repository, and whoever pushed has write access. A fork's
 * pull request is a different path and is not this one - it is untrusted, and
 * it is deliberately not implemented here rather than approximated.
 */
async function createRun(input: DispatchInput, version: any): Promise<number | null> {
  const context: ConcurrencyContext = {
    workflow: String(version.workflow_name || version.workflow_path || ''),
    eventName: 'push',
    ref: input.event.ref,
    sha: input.headSha,
    // What the push touched, so a job can say which paths it cares about.
    changed: input.event.changed ?? [],
    // And what it said, which is the other half of what a per-job `if:` needs
    // and what `on:` filters cannot express at all.
    message: input.event.message ?? '',
  }

  const group = resolveGroup(version.concurrency_group, context)

  try {
    const runId = await createRunWithGraph({
      values: withRedeliveryKey({
        workflow_version_id: Number(version.id),
        repository_id: input.repositoryId,
        state: 'queued',
        event: 'push',
        event_ref: input.event.ref,
        head_sha: input.headSha,
        // What the push touched, kept so a step's `if:` can read it and not
        // only a job's - the control plane has the repository on disk and the
        // runner does not.
        changed_paths: changedPathsColumn(input.event.changed),
        // For a push these are the same commit. They are stored separately
        // because for a fork's pull request they are not, and a reader must be
        // able to see which commit supplied the workflow.
        definition_sha: String(version.source_sha ?? input.headSha),
        trusted: true,
        actor_id: input.actorId ?? null,
        concurrency_group: group,
      }),
      versionId: Number(version.id),
      context,
    })

    return runId
  }
  catch (error) {
    // The unique index did its job: this push already has a run for this
    // version. Any other failure is not a duplicate and is worth raising.
    if (isDuplicate(error))
      return null

    throw error
  }
}

/**
 * Stop the runs this one replaces.
 *
 * A run that has started is stopped only when the workflow asked for it
 * (`cancel-in-progress`, or `intermediate: cancel`): cancelling by default
 * would throw away work somebody is watching. A run still *waiting* in the
 * group is replaced either way, as Actions does - a group holds one running
 * run and one pending run (`supersedePending`).
 *
 * The same steps as `cancelRun` (cancel.ts), because a superseded run is a
 * cancelled run: `cancelling`, its jobs no runner has taken end `cancelled`
 * at once, and a running job is told through its lease and acknowledges.
 * Only touching the run row left its queued jobs queued, and a run whose jobs
 * no runner holds has nothing that will ever report back: it sat in
 * `cancelling` for good, holding its group's slot.
 *
 * Returns what it moved and from where. It runs inside the dispatch's
 * transaction, so it cannot settle or announce: the caller does both once the
 * transaction commits (`finishSuperseded`), which is also what reports the
 * cancellation upstream - a mirror's commit otherwise kept "Run N is waiting
 * for a runner" on GitHub after the run was gone.
 *
 * The other half - holding the newer run *behind* the running one when
 * `cancel-in-progress` is false - is `holdForGroup` below, released by the
 * settler when the run ahead finishes.
 */
async function supersede(
  client: Executor,
  repositoryId: number,
  runId: number,
  group: string | null,
  cancelInProgress: boolean,
  intermediate: string = 'run',
  runNumber: number | null = null,
  headSha: string = '',
): Promise<SupersededRun[]> {
  const moved: SupersededRun[] = []
  if (!group)
    return moved

  const gitDir = lazyGitDir(client, repositoryId)

  /*
   * `skip` and `cancel` differ in one thing: whether a build that has already
   * started is stopped.
   *
   * Three commits in a minute is the case both are for. `cancel` stops
   * whatever is running, which is right when only the newest result matters and
   * the machines are the scarce thing. `skip` lets the started build finish and
   * drops the ones that have not - which is what people usually mean, because
   * the run in progress will produce a result somebody can read while the
   * queued ones would produce two nobody will.
   */
  if (intermediate === 'skip') {
    const waiting = await client
      .selectFrom('workflow_runs')
      .select(['id', 'state', 'head_sha'])
      .where('repository_id', '=', repositoryId)
      .where('concurrency_group', '=', group)
      // Dispatch callbacks can finish out of order. An older callback must
      // never cancel a newer run that has already entered the same group.
      .where('id', '<', runId)
      // A started run can be queued between stages when no job is currently
      // running. Its durable start marker, not that temporary state, decides
      // whether somebody is already waiting on its result.
      .where('state', 'in', ['queued', 'waiting'])
      .whereNull('started_at')
      .execute()

    for (const run of waiting) {
      /*
       * Only for a newer *commit*, which a newer run is not always.
       *
       * A schedule or a manual dispatch can start a run on a commit the branch
       * has moved past, and by run id alone it read as the newer one:
       * zig-anti-virus's scheduled #18 on a stale commit cancelled push #16 on
       * the branch head. So the waiting run goes only when this one's commit
       * descends from it, or at least is not one it already contains: the
       * same commit or an older one keeps it. Where git cannot place the two
       * (a commit not on this node) the old rule stands.
       */
      const order = await compareCommits(await gitDir(), headSha, run.head_sha)
      if (order === 'same' || order === 'older')
        continue

      const cancelled = await client
        .updateTable('workflow_runs')
        .set({
          state: 'cancelled',
          finished_at: new Date().toISOString(),
          conclusion_reason: 'Skipped: a newer commit arrived before this run started.',
        })
        .where('id', '=', Number(run.id))
        .where('state', 'in', ['queued', 'waiting'])
        .whereNull('started_at')
        .returning(['id'])
        .executeTakeFirst()

      // A runner may have claimed the run since the selection above. Its
      // remaining jobs belong to that active run and must stay executable.
      if (!cancelled)
        continue

      await client
        .updateTable('workflow_jobs')
        .set({ state: 'cancelled', finished_at: new Date().toISOString(), condition_reason: 'Skipped: a newer commit arrived before this run started.' })
        .where('workflow_run_id', '=', Number(run.id))
        .where('state', 'in', ['blocked', 'queued'])
        .execute()

      moved.push({ id: Number(run.id), from: String(run.state) })
    }

    return moved
  }

  if (!cancelInProgress && intermediate !== 'cancel')
    return await supersedePending(client, { repositoryId, newerThan: runId, group, by: runNumber, sha: headSha })

  const live = await client
    .selectFrom('workflow_runs')
    .select(['id', 'state', 'head_sha'])
    .where('repository_id', '=', repositoryId)
    .where('concurrency_group', '=', group)
    .where('id', '!=', runId)
    // Only what is still live. A finished run is history and a run already
    // being cancelled does not need telling twice.
    .where('state', 'in', ['queued', 'running', 'waiting', 'paused'])
    .execute()

  const now = new Date().toISOString()
  for (const run of live) {
    /*
     * Never a run on a newer commit than this one.
     *
     * Listeners finish in any order, so the run for an older push can be
     * written after the run for the newer one - and by id alone it read as the
     * newcomer and cancelled the run everybody was waiting on. The `skip`
     * branch above already asked git; this one did not. The stale run is the
     * one that goes instead (`staleInGroup`).
     */
    if (await compareCommits(await gitDir(), headSha, run.head_sha) === 'older')
      continue

    const changed = await client
      .updateTable('workflow_runs')
      .set({ state: 'cancelling', conclusion_reason: supersededReason(group, runNumber) })
      .where('id', '=', Number(run.id))
      .where('state', '=', String(run.state) as any)
      .returning(['id'])
      .executeTakeFirst()

    // A report moved it first; whatever it moved to is its own story.
    if (!changed)
      continue

    const reason = supersededReason(group, runNumber)
    await client
      .updateTable('workflow_jobs')
      .set({ state: 'cancelled', finished_at: now, condition_reason: reason })
      .where('workflow_run_id', '=', Number(run.id))
      .where('state', 'in', ['blocked', 'queued'])
      .execute()
    await client
      .updateTable('workflow_jobs')
      .set({ state: 'cancelling', lease_expires_at: now, condition_reason: reason })
      .where('workflow_run_id', '=', Number(run.id))
      .where('state', '=', 'running')
      .execute()

    moved.push({ id: Number(run.id), from: String(run.state) })
  }

  return moved
}

/** A run `supersede` moved, and the state it was in before. */
interface SupersededRun {
  id: number
  from: string
}

/**
 * A live run in the group on a commit newer than this one, or null.
 *
 * Asked only under `cancel-in-progress`, where two runs in one group never
 * run side by side: `supersede` keeps a run on a newer commit, and without
 * this the older run then ran beside it. The newest commit is the one the
 * group is for, so it is the older run that ends.
 */
async function staleInGroup(client: Executor, input: {
  repositoryId: number
  runId: number
  group: string
  headSha: string
}): Promise<{ id: number, number: number } | null> {
  const live = await client
    .selectFrom('workflow_runs')
    .select(['id', 'number', 'head_sha'])
    .where('repository_id', '=', input.repositoryId)
    .where('concurrency_group', '=', input.group)
    .where('id', '!=', input.runId)
    .where('state', 'in', ['queued', 'running', 'waiting', 'paused'])
    // A run still waiting for somebody's approval may never run at all, so it
    // is no reason to give this one up.
    .where('approval_state', 'in', GROUP_PENDING_APPROVALS as any)
    .execute()

  const gitDir = lazyGitDir(client, input.repositoryId)

  for (const run of live) {
    if (await compareCommits(await gitDir(), input.headSha, run.head_sha) === 'older')
      return { id: Number(run.id), number: Number(run.number) }
  }

  return null
}

/** End a run that arrived after a run on a newer commit in its group. */
async function cancelAsStale(client: Executor, runId: number, group: string, newer: { number: number }): Promise<void> {
  const now = new Date().toISOString()
  const reason = `Superseded: run #${newer.number} in concurrency group \`${group}\` is on a newer commit.`

  await client
    .updateTable('workflow_runs')
    .set({ state: 'cancelled', finished_at: now, conclusion_reason: reason })
    .where('id', '=', runId)
    .where('state', 'in', ['queued', 'waiting'])
    .execute()

  await client
    .updateTable('workflow_jobs')
    .set({ state: 'cancelled', finished_at: now, condition_reason: reason })
    .where('workflow_run_id', '=', runId)
    .where('state', 'in', ['blocked', 'queued'])
    .execute()
}

/**
 * Admit a run to its concurrency group: replace what it supersedes, and hold
 * it behind what it does not.
 *
 * One function for both moments a run joins a group - when it is written, and
 * when a fork's run is approved - because a fork's run that skipped this on
 * approval went straight to `queued` and ran beside the deploy its group
 * exists to serialize.
 */
async function admitToGroup(client: Executor, input: {
  repositoryId: number
  runId: number
  runNumber: number
  group: string
  headSha: string
  versionId: number
  context: ConcurrencyContext | undefined
  values: { event?: unknown, event_ref?: unknown }
  policy: string | null
}): Promise<{ moved: SupersededRun[], newer: { id: number, number: number } | null }> {
  const version = await client.selectFrom('workflow_versions')
    .innerJoin('workflows', 'workflows.id', '=', 'workflow_versions.workflow_id')
    .select(['workflow_versions.cancel_in_progress', 'workflow_versions.cancel_in_progress_expression', 'workflow_versions.intermediate', 'workflows.name as workflow_name', 'workflows.path as workflow_path'])
    .where('workflow_versions.id', '=', input.versionId).executeTakeFirstOrThrow()
  const context = input.context ?? {
    workflow: String(version.workflow_name || version.workflow_path || ''),
    eventName: String(input.values.event ?? ''),
    ref: String(input.values.event_ref ?? '').split('#')[0] ?? '',
    sha: input.headSha,
  }
  const cancelInProgress = cancelsInProgress(version.cancel_in_progress, String(version.cancel_in_progress_expression ?? ''), context)
  const intermediate = input.policy ?? String(version.intermediate ?? 'run')

  const newer = cancelInProgress || intermediate === 'cancel'
    ? await staleInGroup(client, { repositoryId: input.repositoryId, runId: input.runId, group: input.group, headSha: input.headSha })
    : null

  // A run that is itself stale replaces nothing: the run on the newer commit
  // already did whatever replacing there was to do.
  if (newer)
    return { moved: [], newer }

  const moved = await supersede(client, input.repositoryId, input.runId, input.group, cancelInProgress, intermediate, input.runNumber, input.headSha)
  await holdForGroup(client, { repositoryId: input.repositoryId, runId: input.runId, group: input.group, cancelInProgress, intermediate })

  return { moved, newer: null }
}

/**
 * Admit a fork's run to its group now that somebody has approved it.
 *
 * Held for approval, it joined no group when it was written: a run that may
 * never be approved must not cancel or hold up anybody else's. Approval is
 * when it arrives, so this is when it supersedes, waits, or - when a run on a
 * newer commit is already in the group under `cancel-in-progress` - ends.
 *
 * Call with the run already `queued`; `holdForGroup` moves only a queued run.
 */
export async function admitApprovedRun(runId: number): Promise<void> {
  const run: any = await db
    .selectFrom('workflow_runs')
    .select(['id', 'number', 'repository_id', 'workflow_version_id', 'concurrency_group', 'head_sha', 'event', 'event_ref'])
    .where('id', '=', runId)
    .executeTakeFirst()

  const group = String(run?.concurrency_group ?? '').trim()

  if (!run || !group)
    return

  const repositoryId = Number(run.repository_id)
  let moved: SupersededRun[] = []

  await db.transaction(async (handle) => {
    const tx = handle as unknown as Executor

    // The same repository lock creation takes, so an approval and a push
    // admitting to one group at once are serialized rather than interleaved.
    await tx.updateTable('repositories').set({ id: repositoryId }).where('id', '=', repositoryId).execute()

    const declared: any = await tx.selectFrom('workflow_versions').select(['concurrency_group']).where('id', '=', Number(run.workflow_version_id)).executeTakeFirst()
    const policy = String(declared?.concurrency_group ?? '').trim() ? null : await mirrorIntermediate(tx, repositoryId)

    const admission = await admitToGroup(tx, {
      repositoryId,
      runId,
      runNumber: Number(run.number),
      group,
      headSha: String(run.head_sha ?? ''),
      versionId: Number(run.workflow_version_id),
      context: undefined,
      values: { event: run.event, event_ref: run.event_ref },
      policy,
    })

    moved = admission.moved

    if (admission.newer)
      await cancelAsStale(tx, runId, group, admission.newer)
  })

  await finishSuperseded(repositoryId, moved)
}

/** What a run replaced in its concurrency group says, naming the run that replaced it. */
function supersededReason(group: string, by: number | null): string {
  return by
    ? `Superseded by run #${by} in concurrency group \`${group}\`.`
    : `Superseded by a newer run in concurrency group \`${group}\`.`
}

/**
 * The approval states a run held by its concurrency group can be in.
 *
 * A fork's run waiting for a person to approve it is `waiting` too, but on a
 * person rather than on the group: replacing it would discard a decision
 * somebody has not made yet, so only a run nobody has to approve is pending
 * in the group's sense.
 */
const GROUP_PENDING_APPROVALS = ['not-required', 'approved']

/**
 * Cancel the run waiting in a group, because a newer one has joined it.
 *
 * Actions' rule for `concurrency:`, and the one this instance did not follow:
 * a group holds **at most one running run and one pending run**. When another
 * run joins, the pending one is cancelled - with `cancel-in-progress: false`
 * as much as with it; `cancel-in-progress` only adds the running run to what
 * is cancelled. Here every new run used to queue behind the last, so HQ's
 * `ci-refs/heads/main` held five runs `waiting` at once (2026-11-08), each to
 * be worked through in order, an hour and a half apiece, for commits the
 * newest one already contained.
 *
 * Only runs the group holds (`waiting`, nobody's approval outstanding) and
 * only older ones: a callback finishing out of order must never cancel a
 * newer run. A waiting run has handed nothing to a runner, so it ends
 * `cancelled` at once and its jobs with it. The run ahead keeps going.
 *
 * Inside the admission transaction when a run joins, outside it when a group
 * is released (`releaseGroup`); either way the caller settles and announces
 * what moved (`finishSuperseded`).
 */
async function supersedePending(client: Executor, input: {
  repositoryId: number
  newerThan: number
  group: string
  by: number | null
  /** The replacing run's commit. A waiting run on a strictly newer one is kept. */
  sha?: string
  /**
   * Every other waiting run rather than only the older ones by id: the release
   * picks the newest *commit* to go next, which need not be the newest run.
   */
  everyOther?: boolean
}): Promise<SupersededRun[]> {
  const moved: SupersededRun[] = []
  let query = client
    .selectFrom('workflow_runs')
    .select(['id', 'state', 'head_sha'])
    .where('repository_id', '=', input.repositoryId)
    .where('concurrency_group', '=', input.group)
  query = input.everyOther ? query.where('id', '!=', input.newerThan) : query.where('id', '<', input.newerThan)
  const pending = await query
    .where('state', '=', 'waiting')
    .where('approval_state', 'in', GROUP_PENDING_APPROVALS as any)
    .execute()

  const gitDir = lazyGitDir(client, input.repositoryId)
  const now = new Date().toISOString()
  for (const run of pending) {
    // A run on an older commit never replaces one on a newer commit, whatever
    // order they arrived in. Anything else is replaced as before, the same
    // commit included: a group keeps one pending run, as Actions does.
    if (input.sha !== undefined && await compareCommits(await gitDir(), input.sha, run.head_sha) === 'older')
      continue

    const cancelled = await client
      .updateTable('workflow_runs')
      .set({ state: 'cancelled', finished_at: now, conclusion_reason: supersededReason(input.group, input.by) })
      .where('id', '=', Number(run.id))
      // Guarded on the state it was read at: a release that let it go between
      // the read and the write leaves it to run.
      .where('state', '=', 'waiting')
      .returning(['id'])
      .executeTakeFirst()

    if (!cancelled)
      continue

    await client
      .updateTable('workflow_jobs')
      .set({ state: 'cancelled', finished_at: now, condition_reason: supersededReason(input.group, input.by) })
      .where('workflow_run_id', '=', Number(run.id))
      .where('state', 'in', ['blocked', 'queued'])
      .execute()

    moved.push({ id: Number(run.id), from: 'waiting' })
  }

  return moved
}

/** A stored timestamp as epoch milliseconds: a Date, an ISO string, or a zone-less UTC `YYYY-MM-DD HH:MM:SS`. */
function instantOf(value: unknown): number {
  if (value instanceof Date)
    return value.getTime()
  const text = String(value ?? '').trim()
  if (!text)
    return Number.NaN
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(' ', 'T')}Z`)
}

/**
 * A run that replaced runs still waiting to start takes over their place in
 * line: the newest commit, queued since the oldest of the ones it replaced.
 *
 * Without it, a workflow with `intermediate: skip` on a busy branch kept
 * starting over at the back - each push replaced the waiting run with a fresh
 * one - so a low-priority check never reached the age at which the claim stops
 * letting fresh work overtake it (HQ's marketing checks, 2026-10-19).
 */
async function inheritPlaceInLine(client: Executor, runId: number, replaced: number[]): Promise<void> {
  if (!replaced.length)
    return

  const rows: any[] = await client.selectFrom('workflow_jobs')
    .select(['queued_at', 'created_at'])
    .where('workflow_run_id', 'in', replaced)
    .execute()

  let earliest = Number.POSITIVE_INFINITY

  for (const row of rows) {
    const since = row.queued_at ? instantOf(row.queued_at) : instantOf(row.created_at)
    if (Number.isFinite(since) && since < earliest)
      earliest = since
  }

  if (!Number.isFinite(earliest))
    return

  await client.updateTable('workflow_jobs')
    .set({ queued_at: new Date(earliest).toISOString() })
    .where('workflow_run_id', '=', runId)
    .where('state', '=', 'queued')
    .execute()
}

/**
 * Settle and announce the runs a new run replaced, after its transaction
 * committed. Settling finishes one with no job left on a runner (`cancelled`)
 * and releases its group; announcing tells the instance and, for a CI mirror,
 * the upstream commit. Never throws: the new run is already committed, and a
 * webhook outage must not fail the push that created it.
 */
async function finishSuperseded(repositoryId: number, moved: SupersededRun[]): Promise<void> {
  if (!moved.length)
    return
  const { settleAwaitingTriggers, settleRun } = await import('./settle')
  const { announceRunIfMoved } = await import('./announce')
  for (const run of moved) {
    try {
      const current: any = await db.selectFrom('workflow_runs').select(['state']).where('id', '=', run.id).executeTakeFirst()
      const cancelled = String(current?.state ?? '') === 'cancelled'
      const next = cancelled ? 'cancelled' : await settleRun(run.id)
      // The settle is skipped for a run already written cancelled, and the
      // settle is what closes an `await: true` trigger waiting on it from
      // another run - which would otherwise hold that run open for good.
      if (cancelled)
        await settleAwaitingTriggers(run.id, 'cancelled')
      await announceRunIfMoved(repositoryId, run.id, run.from, next)
    }
    catch {
      // The sweep settles it later; an announcement is a courtesy.
    }
  }
}

/**
 * Hold this run behind the one already in its group.
 *
 * The `cancel-in-progress: false` half of `concurrency:`, and the half every
 * forge that ships the key seems to skip. Actions documents it - a second run
 * waits for the first, and a third replaces the second as the one waiting
 * (`supersedePending`) - and a workflow that says `group: production` without
 * `cancel-in-progress` is a workflow asking for exactly one deploy at a time.
 * Running both anyway is not a smaller version of the feature; it is the
 * failure the key was written to prevent.
 *
 * `waiting` rather than `queued`, which is a state the run model already has
 * and nothing was using: the claim will not hand out the jobs of a run in it,
 * so the hold is one state change rather than a rule spread across every job.
 *
 * **Ordered by run id, not by which one asks first.** Two pushes a second apart
 * must land in the order they were pushed, and id order is push order; a queue
 * that released whichever run happened to be polled first would deploy the
 * older commit last.
 */
async function holdForGroup(client: Executor, input: {
  repositoryId: number
  runId: number
  group: string | null
  cancelInProgress: boolean
  intermediate: string
}): Promise<boolean> {
  // Both `run` and `skip` preserve a build that has started. The latest
  // pending run must wait for it; skipping older pending runs does not grant
  // permission to deploy beside the active one.
  if (!input.group || input.cancelInProgress || input.intermediate === 'cancel')
    return false

  const ahead = await blockingRunInGroup(client, input)

  if (!ahead)
    return false

  await client
    .updateTable('workflow_runs')
    .set({
      state: 'waiting',
      // Said on the run, because "queued" with nothing happening for twenty
      // minutes is the most expensive screen in a forge. A reader should learn
      // that this is the concurrency key working, not a runner that is missing.
      conclusion_reason: `Waiting for run #${Number(ahead.number)} in concurrency group \`${input.group}\`.`,
    })
    .where('id', '=', input.runId)
    .where('state', '=', 'queued')
    .execute()

  return true
}

/** The oldest live predecessor, shared by admission and the settler. */
async function blockingRunInGroup(client: Executor, input: { repositoryId: number, runId: number, group: string | null }) {
  const earlier = await client
    .selectFrom('workflow_runs')
    .select(['id', 'number'])
    .where('repository_id', '=', input.repositoryId)
    .where('concurrency_group', '=', input.group)
    .where('id', '<', input.runId)
    // Live: something that will still produce a result. A finished run holds
    // nothing back, and a cancelling one is on its way out.
    .where('state', 'in', ['queued', 'running', 'waiting', 'paused'])
    // Nor does a run waiting for somebody's approval, which may never come.
    .where('approval_state', 'in', GROUP_PENDING_APPROVALS as any)
    .orderBy('id')
    .executeTakeFirst()

  if (earlier)
    return earlier

  /*
   * And a later run that is already going.
   *
   * Only an approved fork run can be admitted after runs newer than itself,
   * and id order alone let it run beside one of them. A later run that is only
   * `waiting` does not count, or two waiting runs would hold each other for
   * good.
   */
  return await client
    .selectFrom('workflow_runs')
    .select(['id', 'number'])
    .where('repository_id', '=', input.repositoryId)
    .where('concurrency_group', '=', input.group)
    .where('id', '>', input.runId)
    .where('state', 'in', ['queued', 'running', 'paused'])
    .orderBy('id')
    .executeTakeFirst()
}

/** A concurrency hold must survive settling control-plane jobs too. */
export async function isConcurrencyHeld(runId: number): Promise<boolean> {
  const run = await db.selectFrom('workflow_runs').select(['state', 'repository_id', 'concurrency_group']).where('id', '=', runId).executeTakeFirst()
  if (run?.state !== 'waiting' || !run.concurrency_group)
    return false
  return Boolean(await blockingRunInGroup(db, { repositoryId: Number(run.repository_id), runId, group: String(run.concurrency_group) }))
}

/**
 * Let the next run in a group go, now that this one has finished.
 *
 * The release side of `holdForGroup`. Exported because the settler calls it,
 * and it lives here beside the hold: two halves of one rule in two files is how
 * one of them gets changed alone.
 *
 * One run per finish: the pending one, which is the newest the group holds.
 * Releasing the whole group at once would turn a serialized deploy into a
 * stampede.
 */
export async function releaseGroup(repositoryId: number, group: string | null): Promise<number | null> {
  if (!group)
    return null

  const busy = await rescue(() => db
    .selectFrom('workflow_runs')
    .select(['id'])
    .where('repository_id', '=', repositoryId)
    .where('concurrency_group', '=', group)
    .where('state', 'in', ['queued', 'running', 'paused'])
    .executeTakeFirst(), null)

  // Something in this group is still going. The release happens when *that*
  // one finishes, which is the guarantee the key is bought for.
  if (busy)
    return null

  /*
   * The newest run the group holds goes next, and any older one it holds is
   * superseded by it.
   *
   * Admission keeps a group to one pending run (`supersedePending`), so there
   * is normally nothing older to cancel. This is the same rule applied at the
   * other end, for a group that holds more than one: groups that filled up
   * before admission enforced it (HQ's main CI, five deep), or any path that
   * ever lets a second one through. Releasing the oldest of those would run
   * a commit the newest one already contains.
   */
  const candidates = await rescue(() => db
    .selectFrom('workflow_runs')
    .select(['id', 'number', 'head_sha'])
    .where('repository_id', '=', repositoryId)
    .where('concurrency_group', '=', group)
    .where('state', '=', 'waiting')
    .where('approval_state', 'in', GROUP_PENDING_APPROVALS as any)
    .orderBy('id', 'desc')
    .execute(), [] as any[])

  /*
   * "The newest" by commit, then by run: a run created last on a commit
   * another waiting run already contains is not the one to release. A stale
   * scheduled run arriving after a push used to win this and cancel the push.
   */
  const held = await newestCommit(repositoryId, candidates as any[])

  if (held) {
    const moved = await supersedePending(db, {
      repositoryId,
      newerThan: Number(held.id),
      group,
      by: Number(held.number),
      sha: String(held.head_sha ?? ''),
      everyOther: true,
    }).catch(() => [] as SupersededRun[])
    await finishSuperseded(repositoryId, moved)
  }

  const next = held ?? await rescue(() => db
    .selectFrom('workflow_runs')
    .select(['id'])
    .where('repository_id', '=', repositoryId)
    .where('concurrency_group', '=', group)
    .where('state', '=', 'waiting')
    .orderBy('id')
    .executeTakeFirst(), null)

  if (!next)
    return null

  await db
    .updateTable('workflow_runs')
    .set({ state: 'queued', conclusion_reason: null })
    .where('id', '=', Number(next.id))
    // Guarded on the state it was read at: two runs finishing at once must not
    // both release the same waiting run and hand its jobs out twice.
    .where('state', '=', 'waiting')
    .execute()

  return Number(next.id)
}

/**
 * Of runs listed newest first, the first whose commit no other one descends
 * from. Without history to go on - one run, commits git cannot place - that
 * is simply the newest run, as before.
 */
async function newestCommit(repositoryId: number, runs: any[]): Promise<any | null> {
  if (runs.length <= 1)
    return runs[0] ?? null

  const gitDir = lazyGitDir(db, repositoryId)

  for (const run of runs) {
    let contained = false

    for (const other of runs) {
      if (other !== run && await compareCommits(await gitDir(), run.head_sha, other.head_sha) === 'older') {
        contained = true
        break
      }
    }

    if (!contained)
      return run
  }

  return runs[0]
}

/**
 * A unique violation, which for this path is *success*: it is what a
 * redelivered webhook looks like, and the guard did its job.
 */
export const isDuplicate = isUniqueViolation

/**
 * Write a run and the graph under it, or write neither.
 *
 * ## Why this is one function and not two statements
 *
 * The graph is built row by row - a job, its steps, the next job - and until
 * this existed the run row was inserted first and committed on its own, so
 * between the two there was a run on the table with half a pipeline under it.
 * Everything that reads runs could see it. The claim query is the one that
 * matters: it takes `queued` jobs from `queued` runs, and a run whose only
 * inserted job so far is `lint` is exactly that. A runner could take it, finish
 * it, and the settler - seeing every job of the run terminal - could conclude
 * the run **green before the jobs it was gating had been written**. The rest of
 * the graph then landed on a finished run.
 *
 * That window is not theoretical. It is where the acceptance suite's
 * `produces the graph the file describes` was failing: it read the jobs the
 * moment a run appeared and saw one of four, in ten milliseconds.
 *
 * So the insert and the graph go in one transaction. Nothing outside sees a
 * run until every job and step under it is there, which is the only form of
 * this rule that does not have to be repeated in each reader.
 *
 * Group admission belongs to the same transaction. A complete queued graph
 * was still claimable before supersede/holdForGroup finished, so a runner
 * could start a second deployment while replacement was blocked on an older
 * pending run. Lock the repository first to serialize grouped dispatches,
 * and commit the graph only after it is admitted or held. The settler and
 * announcements stay outside: neither may publish an uncommitted result.
 *
 * The jobs are copied rather than referenced, as they always were: the run has
 * to stay readable when the definition changes, and a job's state belongs to
 * the run rather than to the workflow.
 */
async function createRunWithGraph(input: {
  /** Event-specific run columns; the transaction allocates the run number. */
  values: Record<string, unknown>
  versionId: number
  context?: ConcurrencyContext
}): Promise<number> {
  let superseded: SupersededRun[] = []
  const created = await db.transaction(async (handle) => {
    /*
     * The two handles do not share a type. The pooled one is generated against
     * this instance's schema; a transaction's is the builder's own generic
     * shape, which knows no tables - so typing the graph builders against it
     * would give up every column name in this file to buy one honest-looking
     * signature. They are the same builder over the same schema at runtime, so
     * the cast is here, once, where the transaction is opened.
     */
    const tx = handle as unknown as Executor
    const repositoryId = Number(input.values.repository_id)

    /*
     * A CI mirror's `intermediate:`, for a workflow that declared no group.
     *
     * The upstream's file cannot say `reviewos.intermediate`, and on runners
     * this instance shares, a busy upstream otherwise queues one full run per
     * commit. So the mirror says it, and its runs are grouped per workflow and
     * ref - the group a person would have written - with the mirror's policy.
     * A workflow with a `concurrency:` of its own keeps it, untouched.
     */
    const policy = String(input.values.concurrency_group ?? '').trim() ? null : await mirrorIntermediate(tx, repositoryId)
    if (policy)
      input.values.concurrency_group = await mirrorGroup(tx, input.versionId, String(input.values.event_ref ?? ''))
    const group = String(input.values.concurrency_group ?? '').trim()

    // Allocate numbers and admit groups under one repository lock, including
    // when no earlier run exists. Reading the number before waiting for this
    // lock lets concurrent distinct events reuse the same stale number.
    // The guarded write takes a transaction-owned lock on PostgreSQL/MySQL
    // and a write lock on SQLite, without changing the repository identity.
    await tx.updateTable('repositories').set({ id: repositoryId })
      .where('id', '=', repositoryId).execute()

    const runNumber = await nextNumber(tx, repositoryId)
    const run: any = await tx
      .insertInto('workflow_runs')
      .values({ ...input.values, number: runNumber } as any)
      .returning(['id'])
      .executeTakeFirst()

    const runId = Number(run?.id)

    /*
     * A fork's run waiting for approval joins its group when it is approved
     * (`admitApprovedRun`), not now. Admitted here, a run nobody may ever
     * approve cancelled the approved run of the same pull request under
     * `cancel-in-progress`, or replaced the one waiting its turn.
     */
    let newer: { id: number, number: number } | null = null

    if (group && String(input.values.approval_state ?? '') !== 'required') {
      const admission = await admitToGroup(tx, {
        repositoryId,
        runId,
        runNumber: Number(runNumber),
        group,
        headSha: String(input.values.head_sha ?? ''),
        versionId: input.versionId,
        context: input.context,
        values: input.values,
        policy,
      })

      superseded = admission.moved
      newer = admission.newer
    }

    // Parent admission precedes job cancellation: claims lock parent then job.
    await createJobs(tx, runId, input.versionId, input.context)

    // Ended after its jobs exist, so they end with it rather than being
    // written queued under a run that is already over.
    if (newer)
      await cancelAsStale(tx, runId, group, newer)

    await inheritPlaceInLine(tx, runId, superseded.filter(run => run.from === 'queued' || run.from === 'waiting').map(run => run.id))

    return runId
  })
  // Committed: the runs it replaced can be settled and announced now.
  await finishSuperseded(Number(input.values.repository_id), superseded)
  return created
}

/**
 * A run, its graph, and the first settle - for the callers that start one
 * outside the push path.
 *
 * The settle is what `createJobsForRun` did here before, and it stays outside
 * the transaction: a run may have work to do before any machine is involved -
 * a barrier at the top of a graph is satisfied the moment the run exists, a
 * gate is waiting for a person from the first second - but that work reads the
 * run as everybody else sees it, and it announces. Announcing from inside a
 * transaction would tell the instance about a run that could still roll back.
 */
export async function startRun(input: {
  values: Record<string, unknown>
  versionId: number
  context?: ConcurrencyContext
}): Promise<number> {
  const runId = await createRunWithGraph(input)

  const { settleRun } = await import('./settle')

  await settleRun(runId)

  return runId
}

async function createJobs(
  client: Executor,
  runId: number,
  versionId: number,
  context?: ConcurrencyContext,
  call: { prefix?: string, depth?: number, trail?: number[], rootNeeds?: string[] } = {},
): Promise<void> {
  // The run exists by now, so a job's group and `if:` can name it. The run's
  // own group could not, and leaves such a reference unresolved.
  context = context ? { ...context, runId } : context

  const definition = await client
    .selectFrom('workflow_version_jobs')
    .select([
      'job_id', 'name', 'position', 'runs_on', 'needs', 'matrix',
      'concurrency_group', 'job_cancel_in_progress', 'job_cancel_in_progress_expression', 'condition',
      'uses', 'call_with', 'call_secrets',
      // The policy the run is judged by, copied onto it below.
      'fail_fast', 'max_parallel', 'timeout_minutes', 'continue_on_error',
      // And what kind of job it is, which decides whether a runner ever sees it.
      'kind', 'settings', 'group_label', 'if_changed', 'priority',
      // The definition's own id, so this job's steps can be copied onto the
      // run. Selected here rather than looked up per job: one query for the
      // graph and one per job for its steps is already the shape below.
      'id',
    ])
    .where('workflow_version_id', '=', versionId)
    .orderBy('position')
    .execute()

  const depth = call.depth ?? 0
  const trail = call.trail ?? [versionId]
  const prefix = call.prefix ?? ''

  // Read once rather than per job. Every row written here carries it: the shard
  // key is what keeps a dispatch - the run, its jobs and the version it came
  // from - on one shard, and a column written only sometimes cannot be routed
  // on at all.
  const repositoryId = await repositoryOf(client, runId)

  /*
   * Where this version was written, so the orchestrator job can be recognised.
   *
   * Read once per version rather than per job, next to the repository id and
   * for the same reason: it is a property of the dispatch, not of a row.
   */
  const sourcePath = await sourcePathOf(client, versionId)

  /*
   * A CI mirror's translation of its upstream's hosted runner labels, and the
   * priority its jobs wait at. Read once, like the two above: both are facts
   * about the repository, not about any one job. Empty for everything that is
   * not a CI mirror, which changes nothing below.
   */
  const hosted = await hostedRunnersOf(client, repositoryId)

  /*
   * What the *whole called workflow* waits for.
   *
   * A call job's `needs:` belongs to the caller's graph, and the jobs it
   * expands into are in the same run - so without grafting it onto the called
   * workflow's root jobs, a called workflow starts immediately however much the
   * caller said it should wait. Grafted onto roots only: a called job that
   * already needs something inside its own workflow is already downstream of
   * them.
   */
  const rootNeeds = call.rootNeeds ?? []

  let position = 0

  for (const job of definition) {
    const own = String(job.needs ?? '').trim()
    const needs = own || rootNeeds.join('\n')

    /*
     * A job that `uses:` another workflow has no steps of its own: what runs is
     * the called workflow's jobs, copied into this same run under the caller's
     * name. One run still shows everything that happened, which is what a
     * person reading a failed pipeline needs.
     */
    if (job.uses) {
      await expandCall({
        client,
        runId,
        repositoryId,
        job,
        context,
        depth,
        trail,
        prefix,
        // What the call itself waits for, which the called workflow's root jobs
        // inherit - and which the call's own row waits for when the call cannot
        // be resolved.
        ownNeeds: needs.split('\n').map(one => one.trim()).filter(Boolean),
        position: position++,
      })

      continue
    }

    /*
     * One row per matrix combination.
     *
     * A matrix of four is four jobs in the run, not one job that somehow ran
     * four times: they succeed and fail separately, they are handed to
     * different runners, and a person looking at a failed run needs to see
     * *which* combination broke. The expansion happened at parse time and was
     * stored on the version - see `Workflow/matrix.ts` for why the order and
     * the include rules are not obvious.
     */
    for (const values of combinationsOf(job.matrix)) {
      /*
       * A job's own concurrency group, resolved against this run *and this
       * combination*.
       *
       * `matrix.node` is available in the expression, which matters: a matrix
       * job whose group names none of its matrix values puts every combination
       * in one group, and under `cancel-in-progress` they cancel each other.
       * Actions behaves the same way, and it is the shape people file bugs
       * about, so the values are offered rather than withheld.
       */
      const group = context
        ? resolveGroup(job.concurrency_group, withMatrix(context, values))
        : null

      /*
       * `if:` decided here rather than left to the execution plane.
       *
       * A job whose condition is false is `skipped` from the moment the run
       * exists, which is what a reader needs to see: a run that shows three
       * queued jobs and only ever runs one is a run nobody can plan around.
       *
       * Only what this side actually knows goes into the context - the event,
       * the ref, the commit, the matrix combination. A condition that reads
       * something else (a step's outcome, a job's status) cannot be answered
       * before anything has run, and `shouldRun` refuses rather than guesses,
       * so the job is skipped with the reason recorded. That is the safe
       * direction: the other one runs a deployment because a condition could
       * not be read.
       */
      const decision = context
        ? shouldRun(job.condition, conditionContext(context, values))
        : { run: true, reason: 'no condition context' }

      /*
       * `if-changed:`, decided here for the same reason `if:` is: a job that
       * is not going to run should say so from the moment the run exists,
       * rather than being queued and then quietly ignored.
       */
      const paths = pathDecision(job.if_changed, context?.changed ?? [])

      /*
       * `skip:` and `branches:` decide here rather than at claim time.
       *
       * Both are statements about whether this job should exist in this run at
       * all, and a job that will never run should read as skipped from the
       * first second - not sit in the queue looking like work nobody has got
       * to, which is how somebody ends up investigating a runner.
       */
      const attributes = settingsOfJob(job.settings)
      const skipped = skipDecision(attributes.skip)
      const branch = branchDecision(attributes.branches, String(context?.ref ?? ''))

      /*
       * And the adjustment for *this* combination, if the job singled one out.
       *
       * Decided here rather than at claim time for the same reason `skip:` is:
       * a combination that is not going to run should read as skipped from the
       * moment the run exists, with the reason on the row.
       */
      const adjusted = values ? adjustmentFor(values as Combination, attributes.adjustments) : null
      const adjustedSkip = skipDecision(adjusted?.skip ?? null)

      /*
       * `runs-on`, with this combination's values in it, and then translated
       * onto this instance's runners when the repository is a CI mirror.
       *
       * `runs-on: ${{ matrix.os }}` is how every cross-platform matrix is
       * written, and the labels used to be stored exactly as written - so the
       * job asked for a runner labelled `${{ matrix.os }}`, which no machine
       * is, and waited for one until its timeout. Filled here, per
       * combination, the way the concurrency group above already was.
       */
      const placed = placeJob({ runsOn: job.runs_on, settings: job.settings, values, context, map: hosted.map })

      const runs = decision.run && paths.run && skipped.run && branch.run && adjustedSkip.run && placed.run
      const why = !decision.run
        ? decision.reason
        : !paths.run
            ? paths.reason
            : !skipped.run
                ? skipped.reason
                : !branch.run ? branch.reason : !adjustedSkip.run ? adjustedSkip.reason : placed.reason

      /*
       * And one row per parallel copy of each of those.
       *
       * `parallelism: 5` is five jobs, for the same reason a matrix of four is
       * four: they are handed to five machines, they succeed and fail
       * separately, and a person looking at a failed run needs to see *which
       * shard* broke. The copies differ by one number, which the job spends on
       * deciding its own share of the work.
       *
       * A job with no `parallelism:` runs this loop once, so there is no branch
       * here and no second insert to keep in step with the first.
       */
      const copies = settingsOfJob(job.settings).parallelism

      /*
       * The job's plugins, resolved to commits and checked against the policy.
       *
       * A failure here makes the job `failed` from the moment the run exists,
       * with the reason on the row: a plugin that will never be permitted is
       * not a job to queue and let a machine discover.
       */
      const plugins = await pluginSettings({ client, runId, settings: job.settings })

      for (let copy = 0; copy < copies; copy++) {
        const created = await client
          .insertInto('workflow_jobs')
          .values({
            workflow_run_id: runId,
            repository_id: repositoryId,
            // Prefixed when this job came from a called workflow, so two
            // workflows that both have a `build` are two rows rather than one
            // collision.
            job_id: prefix ? `${prefix}/${job.job_id}` : job.job_id,
            concurrency_group: group,
            condition: job.condition ?? null,
            condition_reason: !plugins.ok ? plugins.reason : runs ? (job.condition ? decision.reason : null) : why,
            // Actions' shape: `test (ubuntu-latest, 20)`. The values without
            // their keys, because that is what fits in a job list and what
            // somebody scanning a failed run already recognises.
            //
            // A parallel copy adds `(3/5)`, counting from one: the environment
            // hands the job a zero-based index because that is what the split
            // endpoint takes, and a person reading a run is not indexing an
            // array.
            name: shardName(
              callName(prefix, combinationName(String(job.name ?? job.job_id), values, context)),
              copy,
              copies,
            ),
            parallel_index: copies > 1 ? copy : null,
            parallel_total: copies > 1 ? copies : null,
            position: position++,
            /*
             * `blocked` for everything the control plane resolves itself, even
             * with nothing to wait for.
             *
             * `queued` means "a runner may take this", and a gate that no runner
             * may take would sit in it forever. The settler moves them out on
             * the same pass that unblocks the rest of the graph.
             */
            state: !plugins.ok
              ? 'failed'
              : !runs
                  ? 'skipped'
                  : (needs.length > 0 || String(job.kind ?? 'command') !== 'command' ? 'blocked' : 'queued'),
            finished_at: plugins.ok ? null : new Date().toISOString(),
            needs,
            runs_on: placed.runsOn.length > 0 ? placed.runsOn.join('\n') : job.runs_on,
            matrix_values: values ? JSON.stringify(values) : null,
            /*
             * Copied onto the run, like `needs` and `condition` above.
             *
             * These four decide what the run's outcome *means* - whether a
             * failure failed it, whether its siblings were stopped, how long it
             * was allowed to take - and reading them back from a definition that
             * has since been edited would make a finished run's conclusion
             * something nobody can reconstruct.
             */
            fail_fast: isNotFalse(job.fail_fast),
            max_parallel: job.max_parallel ?? null,
            timeout_minutes: job.timeout_minutes ?? null,
            /*
           * `soft-fail:` on an adjustment lands here, on this row only.
           *
           * Which is the whole point: `continue-on-error` is per job, so
           * tolerating the nightly Node version without it means tolerating
           * every version - and a matrix that tolerates everything is a matrix
           * that cannot fail a build.
           */
          continue_on_error: isTrue(job.continue_on_error) || adjusted?.softFail === true,
            kind: job.kind ?? 'command',
            /*
             * The one job of a workflow that was written as a program.
             *
             * Derived from the version's path rather than stored a second time
             * in the definition: a workflow either lives in a `.ts` file or it
             * does not, and a flag that could disagree with the file it came
             * from is a flag that eventually will.
             */
            orchestrator: isOrchestratorJob(String(job.job_id), sourcePath),
            settings: plugins.ok ? plugins.settings : (job.settings ?? null),
            group_label: job.group_label ?? null,
            // A CI mirror's own priority stands in for one the job could not
            // ask for: its workflow lives upstream, where `reviewos:` is refused.
            priority: Number(job.priority ?? 0) || hosted.priority,
          })
          .returning(['id'])
          .executeTakeFirst()

        await copySteps(client, Number(job.id), Number(created?.id), repositoryId)

        // The job's own `cancel-in-progress`, answered against this run and
        // this combination, the same context its group was resolved in.
        const cancels = context
          ? cancelsInProgress(job.job_cancel_in_progress, job.job_cancel_in_progress_expression, withMatrix(context, values))
          : isTrue(job.job_cancel_in_progress)

        await supersedeJobs(client, runId, Number(created?.id), group, cancels)
      }
    }
  }
}

/**
 * Copy a definition's steps onto the job that will run them.
 *
 * Until this existed, a run had no step rows at all: the claim read them
 * straight out of the version tables, which works right up until somebody asks
 * what a step *did*. There was nowhere to write the answer, so a step's result
 * lived only in its log, and restart-from-step could not skip a step because
 * nothing had recorded that it succeeded.
 *
 * ## Copied rather than referenced, like everything else on a run
 *
 * The same rule the job row already follows for `fail_fast`, `timeout_minutes`
 * and `needs`: a finished run has to stay readable after its workflow file is
 * edited or deleted. A run pointing at a version somebody has since rewritten
 * is a run whose conclusion nobody can reconstruct.
 *
 * One insert per job rather than one per step - a job of forty steps is one
 * round trip, and dispatch is a path that runs on every push.
 *
 * ## It used to swallow its own failures, and must not
 *
 * Both statements ended in a `.catch()` that returned nothing, so a job whose
 * steps could not be copied became a job with no steps: it claims, runs
 * nothing, and reports success. Inside the run's transaction that is not a
 * choice this function gets to make anyway - Postgres aborts the whole
 * transaction on the first failed statement, so swallowing here only decides
 * whether the error that surfaces is this one or a later, meaningless "current
 * transaction is aborted". Letting it out rolls the run back, which is the
 * honest outcome: no run at all beats a run that does nothing and says it
 * passed.
 */
async function copySteps(client: Executor, versionJobId: number, jobId: number, repositoryId: number | null): Promise<void> {
  if (!Number.isInteger(jobId) || jobId < 1)
    return

  const steps = await client
    .selectFrom('workflow_version_steps')
    .select([
      'position', 'name', 'command', 'uses', 'inputs', 'env', 'shell',
      'continue_on_error', 'timeout_minutes', 'working_directory', 'condition', 'step_id',
    ])
    .where('workflow_version_job_id', '=', versionJobId)
    .orderBy('position')
    .execute()

  if (steps.length === 0)
    return

  await client
    .insertInto('workflow_steps')
    .values(steps.map((step: any) => ({
      workflow_job_id: jobId,
      repository_id: repositoryId,
      position: Number(step.position ?? 0),
      name: step.name ?? null,
      command: step.command ?? null,
      uses: step.uses ?? null,
      inputs: step.inputs ?? null,
      env: step.env ?? null,
      shell: step.shell ?? null,
      continue_on_error: isTrue(step.continue_on_error),
      timeout_minutes: step.timeout_minutes ?? null,
      working_directory: step.working_directory ?? null,
      condition: step.condition ?? null,
      step_id: step.step_id ?? null,
      state: 'pending',
    })))
    .execute()
}

/** The file a version came from, or null when the row has gone. */
async function sourcePathOf(client: Executor, versionId: number): Promise<string | null> {
  const row: any = await client
    .selectFrom('workflow_versions')
    .select(['source_path'])
    .where('id', '=', versionId)
    .executeTakeFirst()

  return row?.source_path ? String(row.source_path) : null
}

/** `test` with `(3/5)` after it, or `test` when there is only one of it. */
function shardName(name: string, index: number, total: number): string {
  return total > 1 ? `${name} (${index + 1}/${total})` : name
}

/**
 * Copy a called workflow's jobs into this run.
 *
 * A call that cannot be resolved becomes one `skipped` row carrying the reason,
 * rather than nothing at all: a run that silently misses half its pipeline is
 * the failure people spend an afternoon on, and the reason is the only thing
 * that can ever explain it.
 */
async function expandCall(input: {
  client: Executor
  runId: number
  repositoryId: number
  job: any
  context?: ConcurrencyContext
  depth: number
  trail: number[]
  prefix: string
  ownNeeds?: string[]
  position?: number
}): Promise<void> {
  const { client, runId, repositoryId, job, context, depth, trail, prefix } = input
  const name = prefix ? `${prefix}/${job.job_id}` : String(job.job_id)
  const ownNeeds = input.ownNeeds ?? []

  const record = async (reason: string): Promise<void> => {
    await client
      .insertInto('workflow_jobs')
      .values({
        workflow_run_id: runId,
        repository_id: repositoryId,
        job_id: name,
        name: callName(prefix, String(job.name ?? job.job_id)),
        position: 9000,
        state: 'skipped',
        needs: job.needs,
        runs_on: job.runs_on,
        condition_reason: reason,
      })
      .execute()
  }

  if (depth >= MAX_CALL_DEPTH) {
    await record(`workflow calls are nested more than ${MAX_CALL_DEPTH} deep, which is where this stops following them`)
    return
  }

  /*
   * The scope an administrator set, read once per call rather than assumed.
   * Unreadable settings mean the narrow default, which is the safe direction:
   * a database this cannot read must not widen who may call what.
   */
  const scope = callScope(await setting('workflow_call_scope').catch(() => 'same-owner'))

  const resolved = await resolveCall(repositoryId, String(job.uses), parseWith(job.call_with), { scope })

  if (!resolved.ok || !resolved.target) {
    await record(resolved.error ?? 'this call could not be resolved')
    return
  }

  /*
   * A cycle is caught by the trail rather than by the depth limit, because the
   * limit would let one go round three times first - and three copies of a
   * pipeline is worse than none, since somebody has to work out which was
   * real.
   */
  if (trail.includes(resolved.target.versionId)) {
    await record(`\`${resolved.target.path}\` calls itself, directly or through another workflow`)
    return
  }

  /*
   * The called workflow reads its own inputs, not the caller's.
   *
   * `resolveCall` checked the `with:` values against what the called workflow
   * declares and returned them, and they were thrown away: a called job's
   * `if: inputs.deploy` read whatever the *calling* run was dispatched with,
   * which for a push is nothing at all.
   */
  await createJobs(client, runId, resolved.target.versionId, context ? { ...context, inputs: resolved.inputs } : context, {
    prefix: name,
    depth: depth + 1,
    trail: [...trail, resolved.target.versionId],
    rootNeeds: ownNeeds,
  })

  /*
   * And a row for the call itself.
   *
   * Without one, `needs: [call]` in the caller named a job that was not in the
   * run: the graph read it as missing, the settler swept the dependent as
   * unreachable, and the run went **green having skipped the job after the
   * call**. A deploy behind a called build is exactly that shape, and nothing
   * about the run said so.
   *
   * A `wait` barrier, because that is what a call is once its jobs are in the
   * same run: it is finished when they are, it never reaches a machine, and its
   * outputs are the called workflow's declared outputs - resolved by the settler
   * when the barrier is released.
   */
  const called = await client
    .selectFrom('workflow_version_jobs')
    .select(['job_id', 'needs'])
    .where('workflow_version_id', '=', resolved.target.versionId)
    .execute()

  const calledVersionId = resolved.target.versionId

  await rescue(() => client
    .insertInto('workflow_jobs')
    .values({
      workflow_run_id: runId,
      repository_id: repositoryId,
      job_id: name,
      name: callName(prefix, String(job.name ?? job.job_id)),
      position: input.position ?? 8000,
      state: 'blocked',
      kind: 'wait',
      /*
       * Every job of the called workflow, not only its leaves.
       *
       * A leaf-only barrier would be released while a job the leaves did not
       * depend on was still running - which is ordinary in a called workflow
       * that does two independent things.
       */
      needs: called.map(row => `${name}/${row.job_id}`).join('\n'),
      runs_on: job.runs_on,
      // Where the outputs come from when this barrier is released.
      /*
       * And what the call passed, so a called job's claim can be given the
       * call's inputs and only the secrets the call hands on. Recorded here
       * because this barrier is the one row every job of the call can find by
       * its prefix.
       */
      settings: JSON.stringify({
        call: {
          versionId: calledVersionId,
          prefix: name,
          inputs: resolved.inputs,
          secrets: secretsPolicy(job.call_secrets),
        },
      }),
    })
    .execute(), null)
}

/** `deploy / build`, the way Actions names a called workflow's job. */
function callName(prefix: string, name: string): string {
  return prefix ? `${prefix} / ${name}` : name
}

/** The `with:` a call passes, from its stored JSON. */
function parseWith(stored: unknown): Record<string, unknown> {
  const text = String(stored ?? '').trim()

  if (!text)
    return {}

  try {
    const parsed = JSON.parse(text)

    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  }
  catch {
    return {}
  }
}

/** The repository a run belongs to, for resolving a call against it. */
async function repositoryOf(client: Executor, runId: number): Promise<number> {
  const run = await client
    .selectFrom('workflow_runs')
    .select(['repository_id'])
    .where('id', '=', runId)
    .executeTakeFirst()

  return Number(run?.repository_id ?? 0)
}

/**
 * Stop the jobs this one replaces.
 *
 * The job-level twin of `supersede`, and it exists because the workflow level
 * cannot express the case people actually have: a workflow whose runs may
 * overlap, with one deployment job inside it that must not. Only when the job
 * asked for it, for the same reason - cancelling by default would throw away
 * work somebody is watching.
 *
 * Scoped to the repository through the run, so two repositories that happen to
 * write the same group string never touch each other's jobs.
 */
async function supersedeJobs(
  client: Executor,
  runId: number,
  jobId: number,
  group: string | null,
  cancelInProgress: boolean,
): Promise<void> {
  if (!group || !cancelInProgress || !jobId)
    return

  const run = await client
    .selectFrom('workflow_runs')
    .select(['repository_id'])
    .where('id', '=', runId)
    .executeTakeFirst()

  if (!run)
    return

  const siblings = await client
    .selectFrom('workflow_jobs')
    .innerJoin('workflow_runs', 'workflow_runs.id', '=', 'workflow_jobs.workflow_run_id')
    .select(['workflow_jobs.id as id'])
    .where('workflow_runs.repository_id', '=', Number(run.repository_id))
    .where('workflow_jobs.concurrency_group', '=', group)
    .where('workflow_jobs.id', '!=', jobId)
    // Only what is still live: a finished job is history, and one already being
    // cancelled does not need telling twice.
    .where('workflow_jobs.state', 'in', ['queued', 'blocked', 'running'])
    .execute()

  for (const sibling of siblings) {
    await client
      .updateTable('workflow_jobs')
      .set({ state: 'cancelling' })
      .where('id', '=', Number(sibling.id))
      .execute()
  }
}

/**
 * The facts a job's `if:` may read before anything has run.
 *
 * Deliberately small. `steps` and `needs` do not exist yet, and `job.status`
 * is not a thing until a runner reports one - a condition asking for them is
 * refused by `shouldRun` rather than answered with an invented value.
 */
/**
 * The same builder, exported for the test that documents the set.
 *
 * A sandbox is only a sandbox if something checks its edges, and checking them
 * through a whole dispatch would mean a database for a question about a plain
 * object.
 */
export function conditionContextForTest(context: ConcurrencyContext, values: Record<string, unknown> | null): Record<string, unknown> {
  return conditionContext(context, values)
}

function conditionContext(context: ConcurrencyContext, values: Record<string, unknown> | null): Record<string, unknown> {
  const ref = context.ref ?? ''

  /*
   * The documented set a job's `if:` may read, and nothing else.
   *
   * Branch and tag, the trigger, the commit and its message, the changed
   * paths, the matrix combination and the declared inputs. Every one of them
   * is a fact about *this event* - an expression here cannot reach a step's
   * outcome (nothing has run yet, and `shouldRun` refuses rather than guesses)
   * and cannot reach the control plane at all.
   *
   * `ref_type` and the commit message were the two people reached for and did
   * not have: `if: github.ref_type == 'tag'` is how a release job is written,
   * and `contains(github.event.head_commit.message, '[skip ci]')` is the other
   * half of what `on:` filters cannot express per job.
   */
  return {
    github: {
      workflow: context.workflow ?? '',
      event_name: context.eventName ?? '',
      ref,
      ref_name: ref.replace(/^refs\/(?:heads|tags)\//, ''),
      ref_type: ref.startsWith('refs/tags/') ? 'tag' : ref.startsWith('refs/heads/') ? 'branch' : '',
      sha: context.sha ?? '',
      head_ref: context.headRef ?? '',
      base_ref: context.baseRef ?? '',
      ...(context.runId ? { run_id: String(context.runId) } : {}),
      event: {
        ...(context.number ? { number: context.number, pull_request: { number: context.number } } : {}),
        head_commit: { id: context.sha ?? '', message: context.message ?? '' },
      },
    },
    matrix: values ?? {},
    inputs: context.inputs ?? {},
    /*
     * `reviewos.changed` has no Actions equivalent, which is why it is under
     * this instance's own name rather than smuggled into `github`: a workflow
     * that reads it is one that would not run on GitHub, and a reader deserves
     * to see that in the expression rather than discover it on migration.
     */
    reviewos: { changed: [...(context.changed ?? [])] },
  }
}

/** The run's context, with this combination's values available to an expression. */
function withMatrix(context: ConcurrencyContext, values: Record<string, unknown> | null): ConcurrencyContext {
  return values ? { ...context, matrix: values } : context
}

/**
 * The combinations a stored matrix describes, or a single `null` for no matrix.
 *
 * `null` rather than an empty list so the caller writes one row for a job with
 * no matrix without a branch: the loop is the same shape either way.
 */
function combinationsOf(stored: unknown): Array<Record<string, unknown> | null> {
  const text = String(stored ?? '').trim()

  if (!text)
    return [null]

  try {
    const parsed = JSON.parse(text)

    return Array.isArray(parsed) && parsed.length > 0 ? parsed : [null]
  }
  catch {
    // A version whose matrix cannot be read still runs, once. Refusing would
    // turn a storage problem into a repository with no CI.
    return [null]
  }
}

/** `ubuntu-latest, 20`, the way Actions writes a matrix job's name. */
function labelFor(values: Record<string, unknown>): string {
  return Object.values(values)
    .map(value => (value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value)))
    .join(', ')
}

/**
 * A matrix job's name, the way Actions writes it.
 *
 * A `name:` that reads the matrix - `Test (${{ matrix.os }})` - is filled in
 * with this combination's values, and only a name that does not is given the
 * values in brackets after it. Before this, the first kind was shown with the
 * expression still in it and the values appended anyway:
 * `Test (${{ matrix.os }}) (ubuntu-latest)`.
 */
export function combinationName(name: string, values: Record<string, unknown> | null, context?: ConcurrencyContext): string {
  if (!values)
    return name

  if (name.includes('${{')) {
    const filled = fillGroup(name, withMatrix(context ?? EMPTY_CONTEXT, values))
    if (!filled.includes('${{'))
      return filled
  }

  return `${name} (${labelFor(values)})`
}

/** A CI mirror's `intermediate` policy, or null when it has none (or is not a CI mirror). */
async function mirrorIntermediate(client: Executor, repositoryId: number): Promise<string | null> {
  if (!repositoryId)
    return null

  const mirror: any = await client
    .selectFrom('repository_mirrors')
    .select(['run_workflows', 'intermediate'])
    .where('repository_id', '=', repositoryId)
    .executeTakeFirst()

  const policy = String(mirror?.intermediate ?? '')

  return mirror && isTrue(mirror.run_workflows) && ['run', 'skip', 'cancel'].includes(policy) && policy !== 'run' ? policy : null
}

/** The group a mirror's policy puts a run in: its workflow's path and its ref. */
async function mirrorGroup(client: Executor, versionId: number, ref: string): Promise<string> {
  const version: any = await client
    .selectFrom('workflow_versions')
    .innerJoin('workflows', 'workflows.id', '=', 'workflow_versions.workflow_id')
    .select(['workflows.path as path'])
    .where('workflow_versions.id', '=', versionId)
    .executeTakeFirst()

  return `mirror:${String(version?.path ?? versionId)}:${ref}`.slice(0, 500)
}

/** What `fillGroup` is given when a dispatch has no event context: the matrix alone. */
const EMPTY_CONTEXT: ConcurrencyContext = { workflow: '', eventName: '', ref: '', sha: '' }

/** A stored `runs-on`, one label per line. */
function splitStoredLabels(stored: unknown): string[] {
  return String(stored ?? '').split('\n').map(line => line.trim()).filter(Boolean)
}

/** The job-level `container:` image a definition recorded in its settings, or null. */
function containerOf(settings: unknown): string | null {
  try {
    const parsed = JSON.parse(String(settings ?? '{}'))
    return typeof parsed?.container === 'string' && parsed.container ? parsed.container : null
  }
  catch {
    return null
  }
}

/**
 * Where one job runs: its `runs-on` with this combination's values filled in,
 * translated onto this instance's runners by a CI mirror's map - or the reason
 * it does not run here at all.
 *
 * One function for both places a job is placed, the dispatch that creates it
 * and the re-run that puts it back in the queue. A re-run that copied the last
 * attempt's labels instead re-queued the combination its mirror skips under
 * the hosted label nothing here answers to (zig-anti-virus #3), and kept the
 * translation of a map that has since changed.
 */
export function placeJob(input: {
  /** The definition's `runs-on`, one label per line, expressions unfilled. */
  runsOn: unknown
  /** The definition's settings, for the job-level `container:`. */
  settings: unknown
  values: Record<string, unknown> | null
  context?: ConcurrencyContext | null
  map: RunnerMap
}): Translation {
  const scope = withMatrix(input.context ?? EMPTY_CONTEXT, input.values)
  const labels = splitStoredLabels(input.runsOn)
    .map(label => label.includes('${{') ? fillGroup(label, scope).trim() : label)
    .filter(label => label.length > 0)
  const image = containerOf(input.settings)

  return translateRunsOn(labels, input.map, image?.includes('${{') ? fillGroup(image, scope) : image)
}

/**
 * A CI mirror's runner translation and job priority (`runners:` and
 * `priority:` in `mirrors.yml`). An empty map and priority 0 for a repository
 * that is not a CI mirror, and for a mirror that declared neither.
 */
export async function hostedRunnersOf(client: Executor, repositoryId: number): Promise<{ map: RunnerMap, priority: number }> {
  const none = { map: new Map() as RunnerMap, priority: 0 }

  if (!repositoryId)
    return none

  // Not rescued: inside the run's transaction a swallowed failure would only
  // trade this error for Postgres' "current transaction is aborted" later.
  const mirror: any = await client
    .selectFrom('repository_mirrors')
    .select(['run_workflows', 'runner_labels', 'job_priority'])
    .where('repository_id', '=', repositoryId)
    .executeTakeFirst()

  if (!mirror || !isTrue(mirror.run_workflows))
    return none

  const priority = Number(mirror.job_priority ?? 0)

  return {
    map: readRunnerMap(mirror.runner_labels),
    priority: Number.isFinite(priority) ? Math.trunc(priority) : 0,
  }
}

/**
 * Whether a job's `if-changed:` globs match what this event touched.
 *
 * **Unknown paths mean the job runs.** The changed list is empty when the
 * instance could not work out what moved - a force push, a first push, a
 * rewrite past the ceiling - and the two failures are not equal: a job that
 * runs when it need not have costs a machine for a few minutes, and a job that
 * is skipped when it should have run is a broken commit nobody noticed.
 */
/** A definition job's stored `reviewos:` attributes, which are JSON in a column. */
/**
 * The plugins a job asked for, resolved and checked, before the row exists.
 *
 * Returns the settings to store: the same object with `plugins` replaced by
 * what was resolved, or a reason the job cannot run. Checked here rather than
 * at the runner because the answer to "you misspelled `registry`" belongs on
 * the screen where somebody wrote it, and because a plugin the instance does
 * not permit should never be handed to a machine at all.
 *
 * The pool's half of the policy is not asked here: which pool a job runs in is
 * a fact about the runner that claims it, which does not exist yet.
 */
async function pluginSettings(input: {
  client: Executor
  runId: number
  settings: unknown
}): Promise<{ ok: true, settings: string | null } | { ok: false, reason: string }> {
  const raw = String(input.settings ?? '')

  // The common case by a wide margin: no plugins, no repository read, no policy
  // query. Checked textually so a job without the key costs nothing.
  if (!raw.includes('"plugins"'))
    return { ok: true, settings: input.settings === null || input.settings === undefined ? null : raw }

  let parsed: any

  try {
    parsed = JSON.parse(raw)
  }
  catch {
    return { ok: true, settings: raw }
  }

  const entries = Array.isArray(parsed?.plugins) ? parsed.plugins : []

  if (entries.length === 0)
    return { ok: true, settings: raw }

  const run = await input.client
    .selectFrom('workflow_runs')
    .innerJoin('repositories', 'repositories.id', '=', 'workflow_runs.repository_id')
    .select([
      'workflow_runs.head_sha as head_sha',
      'repositories.owner_type as owner_type',
      'repositories.owner_id as owner_id',
      'repositories.name as name',
    ])
    .where('workflow_runs.id', '=', input.runId)
    .executeTakeFirst()

  if (!run)
    return { ok: false, reason: 'this run has no repository to resolve plugins against' }

  const handle = await ownerHandle(input.client, String(run.owner_type), Number(run.owner_id))
  const located = handle ? repositoryPath(handle, String(run.name)) : { path: null as string | null }

  if (!located.path)
    return { ok: false, reason: 'this repository has no directory on this instance' }

  const prepared = await preparePlugins({
    entries: entries.map((entry: { reference?: unknown, parameters?: unknown }) => ({
      reference: String(entry?.reference ?? ''),
      parameters: (entry?.parameters ?? {}) as Record<string, unknown>,
    })),
    gitDir: located.path,
    sha: String(run.head_sha ?? ''),
    ownerType: String(run.owner_type),
    ownerId: Number(run.owner_id),
    policies: await policyLevels({ ownerType: String(run.owner_type), ownerId: Number(run.owner_id) }),
  })

  if (!prepared.ok)
    return { ok: false, reason: prepared.reason }

  return { ok: true, settings: JSON.stringify({ ...parsed, plugins: prepared.plugins }) }
}

/** A handle for an owner of either kind, which is what a repository path needs. */
async function ownerHandle(client: Executor, ownerType: string, ownerId: number): Promise<string | null> {
  const table = ownerType === 'organization' ? 'organizations' : 'users'

  const row = await client
    .selectFrom(table as any)
    .select(['handle'])
    .where('id', '=', ownerId)
    .executeTakeFirst()

  return row?.handle ? String(row.handle) : null
}

function settingsOfJob(settings: unknown): {
  skip: string | null
  branches: string[]
  parallelism: number
  adjustments: MatrixAdjustment[]
} {
  try {
    const parsed = JSON.parse(String(settings ?? '{}'))
    const parallelism = Number(parsed?.parallelism)

    return {
      skip: typeof parsed?.skip === 'string' ? parsed.skip : null,
      branches: Array.isArray(parsed?.branches) ? parsed.branches.map(String) : [],
      // One copy when the definition said nothing, which keeps the loop below
      // the same shape with and without the attribute.
      parallelism: Number.isInteger(parallelism) && parallelism > 0 ? parallelism : 1,
      adjustments: Array.isArray(parsed?.adjustments) ? parsed.adjustments : [],
    }
  }
  catch {
    return { skip: null, branches: [], parallelism: 1, adjustments: [] }
  }
}

function pathDecision(globs: unknown, changed: readonly string[]): { run: boolean, reason: string } {
  const patterns = String(globs ?? '').split('\n').map(line => line.trim()).filter(Boolean)

  if (patterns.length === 0)
    return { run: true, reason: '' }

  if (changed.length === 0)
    return { run: true, reason: '' }

  const matched = changed.some(path => patterns.some(pattern => globMatches(pattern, path)))

  return matched
    ? { run: true, reason: '' }
    : {
        run: false,
        // Named rather than "did not match": the whole value of skipping a job
        // in a monorepository is being able to see *why* it was skipped without
        // opening the file.
        reason: `Nothing this push changed matches ${patterns.map(pattern => `\`${pattern}\``).join(', ')}.`,
      }
}

/**
 * How many paths a run row will carry.
 *
 * A merge of a long-lived branch changes thousands of files, and a column that
 * grew with it would be a run row nobody can load. Two thousand covers every
 * ordinary push and most extraordinary ones.
 */
export const MAX_CHANGED_PATHS = 2000

/**
 * The changed set as it is stored, and whether it had to be cut.
 *
 * The flag is the point. A condition that quietly answers "no, that path did
 * not change" out of a truncated list is the one failure worth designing
 * against, so the truncation travels with the data and the expression context
 * exposes it as `github.changed_files_truncated` for a workflow that wants to
 * be careful.
 */
export function changedPathsColumn(paths: readonly string[] | null | undefined): string | null {
  const all = (paths ?? []).map(one => String(one ?? '')).filter(Boolean)

  if (all.length === 0)
    return null

  const kept = all.slice(0, MAX_CHANGED_PATHS)

  return JSON.stringify({ paths: kept, truncated: kept.length < all.length })
}

/** The stored set, read back. Never throws: an unreadable value is no answer, not a failure. */
export function changedPathsFromColumn(value: unknown): { paths: string[], truncated: boolean } {
  if (!value)
    return { paths: [], truncated: false }

  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value

    return {
      paths: Array.isArray(parsed?.paths) ? parsed.paths.map((one: unknown) => String(one)) : [],
      truncated: parsed?.truncated === true,
    }
  }
  catch {
    /*
     * A row written by a version that is gone, or one somebody edited. Reported
     * as "truncated" rather than as "nothing changed", because those two
     * answers send a conditional in opposite directions and only one of them is
     * safe to be wrong about.
     */
    return { paths: [], truncated: true }
  }
}
