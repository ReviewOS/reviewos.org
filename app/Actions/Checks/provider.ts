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
