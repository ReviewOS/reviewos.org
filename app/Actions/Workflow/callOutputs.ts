/**
 * What a called workflow hands back, and the `jobs` context that produces it.
 *
 * `on.workflow_call.outputs.<name>.value` is the one place an expression reads
 * the **`jobs`** context - `${{ jobs.build.outputs.version }}` - and it is the
 * called workflow's own view of itself: the jobs it declared, whatever names the
 * caller gave them. That is why the prefix is stripped here rather than left in
 * place: a called workflow cannot know it was called `deploy / build`, and an
 * expression written against `jobs.build` has to keep working when it is.
 *
 * Resolved when the call's barrier is released, because that is the moment every
 * job in it has finished - the same moment Actions resolves them, and the only
 * one at which the values exist.
 */

import { db } from '@stacksjs/database'
import { interpolate } from './expression'
import { rescue } from '@stacksjs/error-handling'

/** A declared output, as the version stored it. */
interface DeclaredOutput {
  name: string
  value: string
}

/** What a job left behind, out of its `outputs` column. */
function outputsOf(stored: unknown): Record<string, string> {
  try {
    const parsed = JSON.parse(String(stored ?? '{}'))

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {}

    return Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, String(value)]))
  }
  catch {
    return {}
  }
}

/**
 * The `jobs` context of one called workflow: `jobs.<id>.outputs.<name>`.
 *
 * Built from the rows of this run whose names carry the call's prefix, with the
 * prefix removed. `result` travels with it, because a called workflow that
 * declares `value: ${{ jobs.build.result }}` is asking a reasonable question.
 */
export function jobsContext(
  rows: ReadonlyArray<Record<string, unknown>>,
  prefix: string,
): Record<string, { outputs: Record<string, string>, result: string }> {
  const context: Record<string, { outputs: Record<string, string>, result: string }> = {}
  const marker = `${prefix}/`

  for (const row of rows) {
    const id = String(row.job_id ?? '')

    if (!id.startsWith(marker))
      continue

    /*
     * Only the called workflow's own jobs, not a workflow it called in turn:
     * `deploy/build` belongs to this one and `deploy/build/inner` does not, and
     * a nested call's jobs are that workflow's `jobs` context rather than this
     * one's.
     */
    const own = id.slice(marker.length)

    if (own.includes('/'))
      continue

    const existing = context[own]
    const outputs = { ...(existing?.outputs ?? {}), ...outputsOf(row.outputs) }

    /*
     * A matrix job is several rows under one name. The outputs merge, last row
     * winning per key, which is Actions' behaviour and worth naming as a
     * limitation rather than a design: two combinations that set the same output
     * to different values leave one answer and no record of the other.
     */
    context[own] = { outputs, result: String(row.state ?? '') }
  }

  return context
}

/** The declared outputs of a called version, or none when it declared any badly. */
function declaredOutputs(stored: unknown): DeclaredOutput[] {
  try {
    const parsed = JSON.parse(String(stored ?? '[]'))

    if (!Array.isArray(parsed))
      return []

    return parsed
      .filter((one): one is { name: string, value?: unknown } =>
        Boolean(one) && typeof (one as { name?: unknown }).name === 'string')
      .map(one => ({ name: String(one.name), value: String(one.value ?? '') }))
  }
  catch {
    return []
  }
}

/**
 * Resolve one call's outputs, for the barrier that represents it.
 *
 * Answers an object to store on the call's row, so the caller reads them the way
 * it reads any other job's: `needs.<call>.outputs.<name>`. Empty when the called
 * workflow declared none, which is most of them.
 */
export async function resolveCallOutputs(input: {
  runId: number
  /** The call job's own name, which is the prefix its jobs carry. */
  prefix: string
  /** The called workflow's version, which declared the outputs. */
  versionId: number
}): Promise<Record<string, string>> {
  const version = await rescue(() => db
    .selectFrom('workflow_versions')
    .select(['call_outputs'])
    .where('id', '=', input.versionId)
    .executeTakeFirst(), null)

  const declared = declaredOutputs(version?.call_outputs)

  if (declared.length === 0)
    return {}

  const rows = await db
    .selectFrom('workflow_jobs')
    .select(['job_id', 'state', 'outputs'])
    .where('workflow_run_id', '=', input.runId)
    .execute()

  const jobs = jobsContext(rows, input.prefix)
  const resolved: Record<string, string> = {}

  for (const output of declared) {
    /*
     * `interpolate` rather than `evaluateExpression`, because these are written
     * as templates - `v${{ jobs.build.outputs.version }}` is ordinary - and an
     * expression it cannot resolve is left as written rather than becoming an
     * empty string. A caller that reads `${{ ... }}` back knows the value did
     * not arrive; one that reads nothing cannot tell that from an empty answer.
     */
    try {
      resolved[output.name] = interpolate(output.value, { jobs })
    }
    catch {
      /*
       * `hashFiles` in a call's output, which is the one thing `interpolate`
       * throws for. The parser refuses it there now, so this is a definition
       * stored before it did - and a settle that throws is a run that never
       * finishes, which is worse than one output left as its author wrote it.
       */
      resolved[output.name] = output.value
    }
  }

  return resolved
}

/** What a call barrier records about the call it stands for. */
export interface CallMarker {
  versionId: number
  prefix: string
  /**
   * The `with:` values, checked against what the called workflow declares.
   *
   * Absent on a barrier written before they were recorded. The claim has to
   * read these for a called job's `inputs`, which today still come from the
   * run that made the call.
   */
  inputs?: Record<string, unknown>
  /**
   * The call's `secrets:`, as `secretsPolicy` reads it: `inherit`, or the
   * names the call passes. Absent on an older barrier, and on one whose call
   * said nothing, which passes no secrets in Actions.
   */
  secrets?: { inherit: boolean, named: string[] }
}

/** The `call` marker a barrier carries, when it represents a workflow call. */
export function callMarkerOf(settings: unknown): CallMarker | null {
  try {
    const parsed = typeof settings === 'string' ? JSON.parse(settings) : settings
    const call = (parsed as { call?: { versionId?: unknown, prefix?: unknown, inputs?: unknown, secrets?: unknown } } | null)?.call

    if (!call || typeof call.versionId !== 'number' || !Number.isSafeInteger(call.versionId)
      || call.versionId < 1 || typeof call.prefix !== 'string' || !call.prefix.trim())
      return null

    const marker: CallMarker = { versionId: call.versionId, prefix: call.prefix }

    if (call.inputs && typeof call.inputs === 'object' && !Array.isArray(call.inputs))
      marker.inputs = call.inputs as Record<string, unknown>

    const secrets = call.secrets as { inherit?: unknown, named?: unknown } | undefined

    if (secrets && typeof secrets === 'object' && Array.isArray(secrets.named))
      marker.secrets = { inherit: secrets.inherit === true, named: secrets.named.map(String) }

    return marker
  }
  catch {
    return null
  }
}
