import { Action } from '@stacksjs/actions'
import { db } from '@stacksjs/database'
import { schema } from '@stacksjs/validation'
import { authenticateJob, refuseJobCredential } from './authenticate'
import { protocolOf, refuseProtocol, runnerJson } from './gate'
import { WORKFLOW_PROVIDER, workflowCheckKey } from '../Checks/provider'

/**
 * What a job's steps said about the code, on the lines they said it about.
 *
 * `::error file=src/a.ts,line=12::Undefined name` printed by a compiler becomes
 * a check annotation here, and a check annotation is what the diff renders in
 * the gutter. That path - a tool that knows nothing about this instance, to a
 * message on line 12 of a review - is the reason the workflow command protocol
 * is worth implementing exactly rather than approximately.
 *
 * Authenticated with the job's token, like every other thing a runner says
 * about a job. A runner may only annotate the job it holds, which means an
 * annotation cannot be attributed to a run somebody else is watching.
 *
 * **Everything here is untrusted input.** A runner is somebody else's machine
 * executing hostile code: the path in an annotation is a string a step printed,
 * not a file this instance verified, and the count is capped rather than
 * trusted. What that buys is that the worst a malicious runner can do is put a
 * wrong message on its own run.
 */
export default new Action({
  name: 'AnnotateJob',
  description: 'Report annotations and a summary for the job this runner holds',
  method: 'POST',

  validations: {
    summary: { rule: schema.string() },
    context: { rule: schema.string(), required: false },
    append: { rule: schema.boolean(), required: false },
  },

  responses: {
    200: {
      description: 'How many annotations were recorded, and the check they belong to.',
      schema: {
        type: 'object',
        properties: {
          recorded: { type: 'integer' },
          check_run: { type: 'integer' },
        },
      },
    },
    401: { description: 'The job token is not one this instance issued, or the job is not running.' },
    409: { description: 'Another reporter owns a check under that context on this commit. A job annotates only the checks its workflows made.' },
    426: { description: 'The runner speaks a protocol version this server does not.' },
  },

  async handle(request: RequestInstance) {
    const protocol = protocolOf(request)

    if (!protocol.ok)
      return refuseProtocol(protocol)

    const held = await authenticateJob(request)

    if (!held)
      return await refuseJobCredential(request)

    /*
     * The job's own row, read from the id the token names rather than from
     * anything in the request: a runner that could say which job it is
     * annotating could annotate somebody else's.
     */
    const job = await db
      .selectFrom('workflow_jobs')
      .select(['id', 'workflow_run_id', 'job_id', 'name'])
      .where('id', '=', held.jobId)
      .executeTakeFirst()

    if (!job)
      return runnerJson({ error: 'Unknown job' }, 401)

    const run = await db
      .selectFrom('workflow_runs')
      .select(['id', 'repository_id', 'head_sha', 'number'])
      .where('id', '=', Number(job.workflow_run_id))
      .executeTakeFirst()

    if (!run)
      return runnerJson({ error: 'This job has no run' }, 401)

    const summary = String(request.get('summary') ?? '').slice(0, 60_000)
    const annotations = readAnnotations(request.get('annotations'))

    /*
     * One check per job, found or made.
     *
     * Named for the job rather than the workflow, because that is the grain a
     * reader wants on a pull request: "typecheck failed" is useful, "CI failed"
     * is the thing they already knew.
     */
    /*
     * `context:` names the group these annotations belong to, and the job's own
     * name is the default because that is what a reader wants on a pull
     * request: "typecheck failed" is useful, "CI failed" is the thing they
     * already knew.
     *
     * Naming it explicitly is for the job that reports two independent things -
     * a lint pass and a type pass in one job - which without this would replace
     * each other, so the last one to report would be the only one anybody saw.
     */
    const context = String(request.get('context') ?? '').trim().slice(0, 200)
    const name = context || String(job.name ?? job.job_id ?? 'job')

    /*
     * Only a check this instance's own workflows made, never one somebody
     * else reported.
     *
     * The name is the job's to choose, and it used to find whatever check on
     * the commit carried it: a job could name an external system's check - a
     * required one, a security scan - and replace its summary and annotations
     * with its own. A check another reporter owns is refused rather than
     * shadowed with a second row of the same name, because the newest report
     * under a name is the one a merge reads.
     */
    const named: any[] = await db
      .selectFrom('check_runs')
      .select(['id', 'provider'])
      .where('repository_id', '=', Number(run.repository_id))
      .where('head_sha', '=', String(run.head_sha))
      .where('name', '=', name)
      .orderBy('id', 'asc')
      .execute()

    if (named.some(row => String(row.provider ?? '') !== WORKFLOW_PROVIDER)) {
      return runnerJson({
        error: `Another reporter already owns the ${name} check on this commit`,
        fix: 'Annotate under a context of your own, for example the name of the tool that found these.',
      }, 409)
    }

    const existing = named[0]

    const checkRunId = existing
      ? Number(existing.id)
      : await createCheck(Number(run.repository_id), String(run.head_sha), name, summary, Number(job.id))

    /*
     * A check this job did not make - an earlier attempt's, or a re-run's on
     * the same commit - becomes this job's, and open again: it now reports
     * what this job finds, and closes when this job does.
     */
    if (existing) {
      await db
        .updateTable('check_runs')
        .set({
          ...(summary ? { summary } : {}),
          external_id: workflowCheckKey(Number(job.id)),
          status: 'in_progress',
          conclusion: null,
          completed_at: null,
        })
        .where('id', '=', checkRunId)
        .execute()
    }

    /*
     * Replaced rather than appended, unless the caller asked otherwise.
     *
     * A job that is retried reports again, and two copies of every annotation
     * on one line is a diff nobody can read - so the newest report for a
     * context is the whole of it, and a re-run replaces rather than doubles.
     *
     * `append: true` is for the job that reports in pieces: a test suite that
     * streams findings as it goes has nothing to send twice, and making it hold
     * everything until the end would mean nothing on the diff until the job
     * finished.
     */
    const append = request.get('append') === true || String(request.get('append') ?? '') === 'true'

    if (!append)
      await db.deleteFrom('check_annotations').where('check_run_id', '=', checkRunId).execute()

    for (const annotation of annotations) {
      await db
        .insertInto('check_annotations')
        .values({
          check_run_id: checkRunId,
          repository_id: Number(run.repository_id),
          path: annotation.path,
          start_line: annotation.startLine,
          end_line: annotation.endLine,
          side: 'right',
          level: annotation.level === 'error' ? 'failure' : annotation.level,
          title: annotation.title,
          message: annotation.message,
        })
        .execute()
    }

    /*
     * A cap on what one context may hold, applied after an append.
     *
     * Without it a job that streams findings can grow a check without bound,
     * and a diff that has to render nine thousand annotations stops being a
     * diff. The oldest go, because the newest are the ones a reader is looking
     * at - and it is said in the answer rather than silently.
     */
    const total = await countAnnotations(checkRunId)
    const dropped = total > MAX_PER_CONTEXT ? await trimAnnotations(checkRunId, MAX_PER_CONTEXT) : 0

    return runnerJson({
      recorded: annotations.length,
      check_run: checkRunId,
      context: name,
      dropped,
    })
  },
})

/** A check for this job, when it is the first thing to report one. */
async function createCheck(repositoryId: number, headSha: string, name: string, summary: string, jobId: number): Promise<number> {
  const created = await db
    .insertInto('check_runs')
    .values({
      repository_id: repositoryId,
      head_sha: headSha,
      name,
      status: 'in_progress',
      summary: summary || null,
      // The workflow that produced it, so a reader can tell a check reported by
      // this instance's own runner from one an external system pushed.
      provider: WORKFLOW_PROVIDER,
      // Which job, so finishing the job can finish the check.
      external_id: workflowCheckKey(jobId),
    })
    .returning(['id'])
    .executeTakeFirst()

  return Number(created?.id)
}

interface ReadAnnotation {
  level: 'notice' | 'warning' | 'error'
  message: string
  path: string
  startLine: number
  endLine: number
  title: string | null
}

/**
 * What the runner sent, read defensively.
 *
 * Capped at two hundred: a step in a loop can print an annotation per line of a
 * large file, and a check with fifty thousand of them is a diff that never
 * renders. The cap is here as well as in the runner because the runner is the
 * part this instance does not control.
 */
/** The most annotations one context may hold. A diff cannot render more than this. */
export const MAX_PER_CONTEXT = 500

/** How many this context is holding now. */
async function countAnnotations(checkRunId: number): Promise<number> {
  const rows = await db
    .selectFrom('check_annotations')
    .select(['id'])
    .where('check_run_id', '=', checkRunId)
    .execute()

  return rows.length
}

/** Drop the oldest past the cap, and answer how many went. */
async function trimAnnotations(checkRunId: number, keep: number): Promise<number> {
  const rows = await db
    .selectFrom('check_annotations')
    .select(['id'])
    .where('check_run_id', '=', checkRunId)
    .orderBy('id', 'desc')
    .execute()

  const doomed = rows.slice(keep).map(row => Number(row.id))

  for (const id of doomed)
    await db.deleteFrom('check_annotations').where('id', '=', id).execute()

  return doomed.length
}

function readAnnotations(value: unknown): ReadAnnotation[] {
  const list = Array.isArray(value) ? value : []
  const annotations: ReadAnnotation[] = []

  for (const entry of list.slice(0, 200)) {
    const record = entry && typeof entry === 'object' ? entry as Record<string, unknown> : null

    if (!record)
      continue

    const message = String(record.message ?? '').slice(0, 4000)

    if (!message)
      continue

    const level = String(record.level ?? 'notice').toLowerCase()
    const start = Number(record.start_line ?? 0)
    const end = Number(record.end_line ?? start)

    annotations.push({
      level: level === 'error' || level === 'warning' ? level : 'notice',
      message,
      // A path is a string a step printed. Trimmed of a leading `./` so it
      // matches the diff's paths, and otherwise taken as it came: verifying it
      // against the tree would refuse a generated file that is not committed,
      // which is a real thing tools report on.
      path: String(record.path ?? '').replace(/^\.\//, '').slice(0, 500),
      startLine: Number.isFinite(start) && start > 0 ? start : 1,
      endLine: Number.isFinite(end) && end >= start ? end : (Number.isFinite(start) && start > 0 ? start : 1),
      title: record.title ? String(record.title).slice(0, 200) : null,
    })
  }

  return annotations
}
