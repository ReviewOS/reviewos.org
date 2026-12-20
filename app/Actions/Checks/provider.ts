/**
 * The provider a workflow's own checks carry, and the only one a job may
 * annotate.
 *
 * Reserved: `ReportCheck` refuses it from any other reporter. A job writes to
 * the checks its workflows made and to nothing else on the commit, so a
 * reporter that could claim the name would be offering every job its check to
 * rewrite.
 */
export const WORKFLOW_PROVIDER = 'workflow'

/**
 * The `external_id` a job's annotation check carries: which job it reports for.
 *
 * Without it nothing could find the check again when the job finished, and
 * every check a job made by annotating sat `in_progress` forever - a pull
 * request showing a check that never ends, and a required one that never lets
 * it merge.
 */
export function workflowCheckKey(jobId: number): string {
  return `job:${jobId}`
}

/** The conclusion a finished job gives the checks it made. */
export type JobConclusion = 'success' | 'failure' | 'neutral' | 'cancelled' | 'skipped'

export function conclusionOfJob(state: string, tolerated: boolean): JobConclusion | null {
  switch (state) {
    case 'succeeded': return 'success'
    // A failure the workflow said to tolerate is not a green check, which
    // would hide it, and not a red one, which would block on it.
    case 'failed': return tolerated ? 'neutral' : 'failure'
    case 'cancelled': return 'cancelled'
    case 'skipped': return 'skipped'
    default: return null
  }
}
