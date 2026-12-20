import type { CheckDetail } from '../../Webhooks/payloads'
import { Action } from '@stacksjs/actions'
import { schema, isEnumInput } from '@stacksjs/validation'
import { RATE_LIMIT_HEADERS, REPOSITORY_ERRORS } from '../../Api/documented'
import { notifyProgramsOnly } from '../../Notifications/emit'
import { authorizeRepository } from '../Repo/authorize'
import { webUrl } from '../Support/links'
import { dbTimestamp } from '../Support/sql'
import { isUniqueViolation } from '../Support/unique'
import { WORKFLOW_PROVIDER } from './provider'

/**
 * The most a `text` column holds on MySQL, in bytes. Postgres would take more,
 * and a report that only works on one engine is a report that fails on the
 * other the day an instance moves.
 */
const TEXT_BYTES = 65_535

/** The longest annotation path kept: PATH_MAX, which no file in a commit exceeds. */
const MAX_PATH_LENGTH = 4096

/**
 * How long each reported field may be, in characters for the `varchar`
 * columns and in bytes for the `text` ones - each the width of the column it
 * lands in.
 */
const LIMITS = {
  name: 255,
  context: 255,
  description: 500,
  output_title: 255,
  provider: 100,
  external_id: 255,
  idempotency_key: 255,
} as const

const TEXT_FIELDS = new Set(['summary', 'output_text', 'details_url', 'target_url'])

/**
 * What a CI system posts when it has something to say about a commit.
 *
 * One endpoint for both shapes - a commit status and a check run - because a
 * reporter has one question ("here is my verdict") and splitting it across two
 * endpoints means two places the permission check, the idempotency and the
 * out-of-order rules have to be right.
 *
 * ## Behind `checks`, which is not `contents`
 *
 * The fine-grained rule phase 9 asks for: reporting a verdict is not permission
 * to push code or to administer anything. A CI token that could push is a CI
 * token whose compromise is a supply chain incident, and CI tokens live in more
 * places than any other credential an organization has.
 *
 * ## Idempotency, and why it is a database constraint
 *
 * A reporter retries a create when the connection drops after the row was
 * written and before the response arrived. Without a key it gets a second run,
 * which sits `queued` forever and blocks a merge on a check that no longer
 * exists anywhere. Checked-then-inserted, two retries at once both find nothing
 * and both insert - so the uniqueness is on the column and the duplicate is
 * caught by the failure rather than prevented by a look.
 *
 * ## A late report cannot undo a finished one
 *
 * CI systems deliver out of order, and a `queued` that arrives after a
 * `completed` would otherwise reopen a check that has already reported. The
 * transition is compared before it is applied: forward and equal states are
 * written, backward ones are answered with the row as it stands.
 */
export default new Action({
  name: 'ReportCheck',
  description: 'Report a commit status or a check run',
  method: 'POST',

  validations: {
    owner: { rule: schema.string().required() },
    repository: { rule: schema.string() },
    sha: { rule: schema.string().required() },
    kind: { rule: schema.enum(['status', 'check_run']) },
    name: { rule: schema.string().max(LIMITS.name) },
    context: { rule: schema.string().max(LIMITS.context) },
    description: { rule: schema.string().max(LIMITS.description) },
    output_title: { rule: schema.string().max(LIMITS.output_title) },
    provider: { rule: schema.string().max(LIMITS.provider) },
    external_id: { rule: schema.string().max(LIMITS.external_id) },
    idempotency_key: { rule: schema.string().max(LIMITS.idempotency_key) },
  },

  responses: {
    200: {
      description: 'The run as it now stands. `ignored` is present when a late report was refused because a later one had already been recorded - which is not an error from the reporter\'s side, so it is not answered as one.',
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          status: { type: 'string', enum: ['queued', 'in_progress', 'completed'] },
          conclusion: { type: 'string', nullable: true },
          ignored: { type: 'string' },
        },
      },
    },
    201: {
      description: 'A check run or commit status was created.',
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          context: { type: 'string', description: 'On a commit status, where a check run has a name.' },
          status: { type: 'string' },
          state: { type: 'string', description: 'On a commit status: pending, success, failure or error.' },
          conclusion: { type: 'string', nullable: true },
        },
      },
    },
    ...REPOSITORY_ERRORS,
    409: { description: 'The idempotency key is already in use by a check run in another repository. Keys are the reporter\'s own, so choose one that names the repository.' },
    422: { description: 'A malformed sha, an unknown state, a completed run with no conclusion, or a field longer than this instance stores.' },
  },

  responseHeaders: RATE_LIMIT_HEADERS,

  async handle(request: RequestInstance) {
    /*
     * `checks:write` rather than `contents:write`.
     *
     * `check:report` is the ability, and `app/TokenScopes.ts` maps it to the
     * `checks` scope - so a token granted only that can report a verdict and
     * cannot push a commit, which is the whole point of the separation. The
     * coverage endpoint already uses the same ability.
     */
    const auth = await authorizeRepository(request, 'check:report')

    if (!auth.ok)
      return response.json({ error: auth.error }, auth.status)

    const { repository, user } = auth.context
    const sha = String(request.get('sha') ?? '').trim()

    if (!/^[0-9a-f]{40}$/i.test(sha))
      return response.json({ error: 'A full 40-character commit sha is required.' }, 422)

    const kind = String(request.get('kind') ?? 'check_run')

    /*
     * Enough to name the repository in a webhook body, carried rather than
     * looked up again: the payload says `owner/name`, and re-reading the row
     * per report would be a query per check transition on a busy morning.
     */
    const about = {
      repositoryId: Number(repository.id),
      // The handle the caller addressed, which is what resolved this
      // repository a moment ago. Re-deriving it from `owner_type` and
      // `owner_id` would be a second query per check transition, and on a busy
      // morning that is a query per transition per check.
      owner: String(request.get('owner') ?? '').trim().toLowerCase(),
      repository: String(repository.name),
      actorId: user?.id ?? 0,
      actorHandle: String(user?.handle ?? ''),
    }

    if (kind === 'status')
      return await reportStatus(request, about, sha, user?.id ?? null)

    return await reportCheckRun(request, about, sha, user?.id ?? null)
  },
})

/**
 * A commit status: a name, a state, and a link.
 *
 * Appended rather than updated. A CI system posts `pending` and then `success`
 * under one context and both rows are kept - the rollup reads the newest, and
 * "did this always pass, or did somebody re-run it until it did" stays a
 * question the history can answer.
 */
async function reportStatus(request: any, about: About, sha: string, creatorId: number | null): Promise<Response> {
  const repositoryId = about.repositoryId
  const context = String(request.get('context') ?? '').trim()
  const state = String(request.get('state') ?? '').trim()

  if (!context)
    return response.json({ error: 'A status needs a context, for example ci/build.' }, 422)

  if (!isEnumInput(state, ['pending', 'success', 'failure', 'error']))
    return response.json({ error: 'state must be pending, success, failure or error.' }, 422)

  const overlong = firstOverlong({
    context,
    description: request.get('description'),
    target_url: request.get('target_url'),
  })

  if (overlong)
    return response.json({ error: overlong }, 422)

  const created = await db
    .insertInto('commit_statuses')
    .values({
      repository_id: repositoryId,
      sha,
      context,
      state,
      target_url: webUrl(request.get('target_url')) || null,
      description: String(request.get('description') ?? '') || null,
      creator_id: creatorId,
    })
    .returning(['id'])
    .executeTakeFirst()

  await announce(about, 'status:reported', {
    name: context,
    sha,
    // A status has no lifecycle of its own: it *is* the report. `pending` is
    // the one state that has not concluded, and calling it completed would tell
    // a gate to act on a check that is still running.
    status: state === 'pending' ? 'in_progress' : 'completed',
    conclusion: state === 'pending' ? null : state === 'success' ? 'success' : 'failure',
    attempt: 1,
    details_url: webUrl(request.get('target_url')),
    summary: String(request.get('description') ?? ''),
  })

  return response.json({ id: Number(created?.id), context, state }, 201)
}

/** The order a check run's status may move in. Backwards is refused. */
const STATUS_ORDER: Record<string, number> = { queued: 0, in_progress: 1, completed: 2 }

/**
 * A check run: created, then updated as it progresses.
 *
 * One endpoint for both, keyed on the idempotency key or on the run's id. A
 * reporter that has our id sends it; one that has only its own key sends that;
 * one that has neither is creating.
 */
async function reportCheckRun(request: any, about: About, sha: string, reporterId: number | null): Promise<Response> {
  const repositoryId = about.repositoryId
  const name = String(request.get('name') ?? '').trim()
  const status = String(request.get('status') ?? 'queued').trim()

  if (!name)
    return response.json({ error: 'A check run needs a name.' }, 422)

  if (!isEnumInput(status, ['queued', 'in_progress', 'completed']))
    return response.json({ error: 'status must be queued, in_progress or completed.' }, 422)

  const conclusion = String(request.get('conclusion') ?? '').trim() || null
  if (conclusion !== null && !isEnumInput(conclusion, ['success', 'failure', 'neutral', 'cancelled', 'timed_out', 'action_required', 'skipped', 'stale']))
    return response.json({ error: 'Unknown check conclusion.' }, 422)

  if (status === 'completed' && !conclusion)
    return response.json({ error: 'A completed check run needs a conclusion.' }, 422)

  const idempotencyKey = String(request.get('idempotency_key') ?? '').trim() || null
  const id = Number(request.get('id') ?? 0)
  const provider = String(request.get('provider') ?? '') || null

  /*
   * Measured against the columns before anything is written.
   *
   * A 300-character name used to reach the insert and come back as a 500, which
   * a reporter reads as this instance being down and retries - forever, since
   * the next attempt is just as long. Refused rather than shortened: the name
   * is what a branch rule requires by, and a truncated one would be a check
   * that never satisfies the rule naming it.
   */
  const overlong = firstOverlong({
    name,
    provider,
    external_id: request.get('external_id'),
    idempotency_key: idempotencyKey,
    output_title: request.get('output_title'),
    summary: request.get('summary'),
    output_text: request.get('output_text'),
    details_url: request.get('details_url'),
  })

  if (overlong)
    return response.json({ error: overlong }, 422)

  /*
   * `workflow` is this instance's own runner, and a job may write to checks
   * that carry it. A reporter claiming it would be handing every job on the
   * commit its check to rewrite.
   */
  if (provider === WORKFLOW_PROVIDER)
    return response.json({ error: `provider \`${WORKFLOW_PROVIDER}\` is reserved for this instance's own workflows.` }, 422)

  const fields = {
    repository_id: repositoryId,
    head_sha: sha,
    name,
    status,
    conclusion,
    details_url: webUrl(request.get('details_url')) || null,
    summary: String(request.get('summary') ?? '') || null,
    output_title: String(request.get('output_title') ?? '') || null,
    output_text: String(request.get('output_text') ?? '') || null,
    provider,
    external_id: String(request.get('external_id') ?? '') || null,
    reporter_id: reporterId,
    attempt: Number(request.get('attempt')) || 1,
    completed_at: status === 'completed' ? new Date().toISOString() : null,
    // When this report was recorded, which is what orders it against a
    // commit status of the same name in the rollup.
    updated_at: dbTimestamp(),
  }

  const run: CheckRunReport = { request, about, sha, name, status, conclusion, fields }

  /*
   * The key is looked up within this repository, never across the table.
   *
   * The column is unique instance-wide, so a lookup without the repository
   * found any repository's run that used the same key - and a token allowed to
   * report on one repository could send another's key and rewrite that run's
   * repository, commit, name and verdict.
   */
  const existing: any = id
    ? await db.selectFrom('check_runs').selectAll().where('id', '=', id).where('repository_id', '=', repositoryId).executeTakeFirst()
    : idempotencyKey
      ? await keyedRun(repositoryId, idempotencyKey)
      : null

  if (existing)
    return await applyToExisting(run, existing)

  let created: any

  try {
    created = await db
      .insertInto('check_runs')
      .values({ ...fields, idempotency_key: idempotencyKey, started_at: new Date().toISOString() })
      .returning(['id'])
      .executeTakeFirst()
  }
  catch (error) {
    if (!idempotencyKey || !isUniqueViolation(error))
      throw error

    /*
     * Two retries of one create at once, and the other got there first. Both
     * found nothing; the constraint let one in. This one is now an update of
     * the run its twin created, under the same transition rules as any other.
     */
    const winner = await keyedRun(repositoryId, idempotencyKey)

    if (winner)
      return await applyToExisting(run, winner)

    // Held by a run in a repository this caller does not report on. Said
    // without naming it, since whose key it is is not this caller's business.
    return response.json({ error: 'That idempotency key is already in use. Use one that names this repository.' }, 409)
  }

  await writeAnnotations(request, Number(created?.id), repositoryId)

  await announce(about, 'check:reported', {
    name,
    sha,
    status,
    conclusion,
    attempt: Number(fields.attempt) || 1,
    details_url: webUrl(fields.details_url),
    summary: String(fields.summary ?? ''),
  })

  return response.json({ id: Number(created?.id), name, status, conclusion }, 201)
}

/** A run in this repository under the reporter's own key. */
async function keyedRun(repositoryId: number, key: string): Promise<any> {
  return await db
    .selectFrom('check_runs')
    .selectAll()
    .where('repository_id', '=', repositoryId)
    .where('idempotency_key', '=', key)
    .executeTakeFirst()
}

/** One check run report, read and measured, before it touches a row. */
interface CheckRunReport {
  request: any
  about: About
  sha: string
  name: string
  status: string
  conclusion: string | null
  fields: Record<string, unknown>
}

/** A report about a run that already exists: applied forward, or answered as it stands. */
async function applyToExisting(run: CheckRunReport, existing: any): Promise<Response> {
  const { request, about, sha, name, status, conclusion, fields } = run

  /*
   * The transition, compared before it is applied.
   *
   * A `queued` arriving after a `completed` is a delivery that overtook itself,
   * and applying it would reopen a check that has already reported - unblocking
   * a merge, or blocking one that had passed, depending on which way round. The
   * row as it stands is returned rather than an error, because from the
   * reporter's side nothing is wrong: it sent what it had.
   */
  if (STATUS_ORDER[status]! < STATUS_ORDER[String(existing.status)]!) {
    return response.json({
      id: Number(existing.id),
      name: String(existing.name),
      status: String(existing.status),
      conclusion: existing.conclusion ? String(existing.conclusion) : null,
      ignored: 'a later report has already been recorded for this run',
    })
  }

  await db.updateTable('check_runs').set(fields as any).where('id', '=', Number(existing.id)).execute()
  await writeAnnotations(request, Number(existing.id), about.repositoryId)

  await announce(about, 'check:reported', {
    name,
    sha,
    status,
    conclusion,
    attempt: Number(fields.attempt) || 1,
    details_url: webUrl(fields.details_url),
    summary: String(fields.summary ?? ''),
  })

  return response.json({ id: Number(existing.id), name, status, conclusion })
}

/**
 * The annotations that came with this report.
 *
 * Replaced wholesale, because a reporter sends the annotations it currently
 * has: a re-run that fixed two of five lint errors sends three, and merging
 * them into the five already stored would leave the two it fixed on the diff
 * forever.
 */
async function writeAnnotations(request: any, checkRunId: number, repositoryId: number): Promise<void> {
  const raw = request.get('annotations')

  if (!raw || !checkRunId)
    return

  let annotations: any[]

  try {
    annotations = typeof raw === 'string' ? JSON.parse(raw) : raw
  }
  catch {
    return
  }

  if (!Array.isArray(annotations))
    return

  await db.deleteFrom('check_annotations').where('check_run_id', '=', checkRunId).execute()

  for (const annotation of annotations.slice(0, 500)) {
    const path = String(annotation?.path ?? '').trim()
    const startLine = Number(annotation?.start_line ?? annotation?.line ?? 0)

    // A path longer than any filesystem allows is not a file in this commit,
    // and the column that holds it has a ceiling of its own.
    if (!path || path.length > MAX_PATH_LENGTH || !Number.isInteger(startLine) || startLine < 1)
      continue

    await db.insertInto('check_annotations').values({
      check_run_id: checkRunId,
      // Carried from the check run rather than joined to it: the shard key is
      // what keeps a check report on one shard under Vitess, and a column that
      // is only written sometimes is a column that cannot be routed on.
      repository_id: repositoryId,
      path,
      start_line: startLine,
      // A single-line annotation has no end, and storing the start rather than
      // null means every reader does the same arithmetic.
      end_line: Number(annotation?.end_line ?? startLine) || startLine,
      side: String(annotation?.side ?? 'right') === 'left' ? 'left' : 'right',
      level: ['notice', 'warning', 'failure'].includes(String(annotation?.level)) ? String(annotation.level) : 'warning',
      // Shortened rather than refused: one annotation's long title is not a
      // reason to drop the other four hundred, and a title is a label.
      title: String(annotation?.title ?? '').slice(0, LIMITS.output_title) || null,
      message: withinBytes(String(annotation?.message ?? ''), TEXT_BYTES) || 'Reported by a check',
      raw_details: withinBytes(String(annotation?.raw_details ?? ''), TEXT_BYTES) || null,
    } as any).execute()
  }
}

/** The first field that would not fit its column, as a sentence, or null. */
function firstOverlong(values: Record<string, unknown>): string | null {
  for (const [field, value] of Object.entries(values)) {
    if (value === undefined || value === null)
      continue

    const text = String(value)

    if (TEXT_FIELDS.has(field)) {
      if (Buffer.byteLength(text, 'utf8') > TEXT_BYTES)
        return `${field} may be at most ${TEXT_BYTES} bytes.`
      continue
    }

    const limit = (LIMITS as Record<string, number>)[field]
    if (limit !== undefined && text.length > limit)
      return `${field} may be at most ${limit} characters.`
  }

  return null
}

/** Text cut to fit a byte budget without splitting a character. */
function withinBytes(text: string, limit: number): string {
  if (Buffer.byteLength(text, 'utf8') <= limit)
    return text

  const cut = new TextDecoder().decode(new TextEncoder().encode(text).subarray(0, limit))
  return cut.replace(/\uFFFD+$/, '')
}

/** Who and what a report is about, carried from the authorized request. */
interface About {
  repositoryId: number
  owner: string
  repository: string
  actorId: number
  actorHandle: string
}

/**
 * Tell the programs waiting on this commit.
 *
 * **After the write, never before**, like every other event in this codebase: a
 * receiver that reads the check back the moment it hears about it must see what
 * it was told, and the other order is a race that only appears under load and
 * reads as the API lying.
 *
 * A backward transition is deliberately silent. It changed nothing, and an
 * event saying a completed check is queued again would have a merge queue
 * reopen a gate that had already closed.
 *
 * Never throws, and not awaited for its effect: a webhook is a consequence of
 * somebody's report and must not be able to fail it. A CI system whose POST
 * returns 500 because a receiver is down retries the report, and the second
 * report is the duplicate the idempotency rules exist to absorb.
 */
async function announce(about: About, event: 'check:reported' | 'status:reported', check: CheckDetail): Promise<void> {
  await notifyProgramsOnly(event, {
    actorId: about.actorId,
    actorHandle: about.actorHandle,
    repositoryId: about.repositoryId,
    owner: about.owner,
    repository: about.repository,
    // A check is about a commit, and `subject` stays the repository rather than
    // being stretched to mean a sha: a receiver routing on `subject.type`
    // should not have to learn a fourth value to keep working. The commit is in
    // `check.sha`, where a receiver that cares about it is already looking.
    subjectType: 'repository',
    subjectId: about.repositoryId,
    title: `${check.name} on ${check.sha.slice(0, 10)}`,
    check,
  })
}
