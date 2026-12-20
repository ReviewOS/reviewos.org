import { db } from '@stacksjs/database'
import { conclusionOfJob, WORKFLOW_PROVIDER, workflowCheckKey } from '../Checks/provider'

/**
 * Close the checks a run's finished jobs made by annotating.
 *
 * Called from the settler, because a job reaches a terminal state by several
 * routes - a runner's report, a lapsed lease, `fail-fast`, a cancellation - and
 * a completion wired to one of them is one the others never do. One read finds
 * the open checks, which on almost every settle is none, so settling stays a
 * query rather than a write per job.
 */
export async function completeJobChecks(runId: number, now: Date = new Date()): Promise<number> {
  const jobs: any[] = await db
    .selectFrom('workflow_jobs')
    .select(['id', 'state', 'continue_on_error'])
    .where('workflow_run_id', '=', runId)
    .execute()

  const finished = new Map<string, { state: string, tolerated: boolean }>()

  for (const job of jobs) {
    const state = String(job.state ?? '')
    if (conclusionOfJob(state, false))
      finished.set(workflowCheckKey(Number(job.id)), { state, tolerated: job.continue_on_error === true || Number(job.continue_on_error) === 1 })
  }

  if (finished.size === 0)
    return 0

  const open: any[] = await db
    .selectFrom('check_runs')
    .select(['id', 'external_id'])
    .where('provider', '=', WORKFLOW_PROVIDER)
    .where('external_id', 'in', [...finished.keys()])
    .where('status', '!=', 'completed')
    .execute()

  let closed = 0

  for (const check of open) {
    const job = finished.get(String(check.external_id))
    if (!job)
      continue

    await db
      .updateTable('check_runs')
      .set({ status: 'completed', conclusion: conclusionOfJob(job.state, job.tolerated), completed_at: now.toISOString() })
      .where('id', '=', Number(check.id))
      .where('status', '!=', 'completed')
      .execute()

    closed++
  }

  return closed
}
