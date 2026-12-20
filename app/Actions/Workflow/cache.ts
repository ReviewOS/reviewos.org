/**
 * Saving a workspace snapshot, and finding one to restore.
 *
 * The control plane's half of dependency caching. The runner makes the archive
 * and unpacks it; everything about *which* archive - the key, the scope a run
 * may write, the scopes it may read, whether an entry is fresh enough to be
 * worth a download - is decided here, on the instance, because a runner is
 * somebody else's program and the scope rules are a security boundary rather
 * than an optimisation.
 *
 * The bytes go through the phase 18 blob store, which means a snapshot is on
 * object storage wherever this instance keeps everything else, and two branches
 * whose lockfiles agree cost one file rather than two.
 */

import { db } from '@stacksjs/database'
import { blobStore } from '../Git/blobs'
import { canRestore, canSave, readableScopes, writableScope } from './cacheScope'
import type { RunFacts } from './cacheScope'
import { rescue } from '@stacksjs/error-handling'
import { MAX_REQUEST_BODY_BYTES } from '../Artifact/storage'
import { isUniqueViolation } from '../Support/unique'

/**
 * How big a snapshot may be.
 *
 * Two gigabytes is far more than an install of anything reasonable and is also
 * where `size_bytes` stops fitting the column - the two coinciding is
 * convenient rather than a coincidence worth relying on, so the check is here
 * as well as implied there.
 *
 * The reason for a ceiling at all is that a cache stops paying above some size:
 * downloading and unpacking three gigabytes over a network is slower than
 * installing from a registry, so a workflow that hits this is one the cache was
 * making worse.
 */
export const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024 * 1024

/**
 * The most one request body may carry to this instance, which is one number
 * for every upload and lives beside the artifact ceilings. A larger snapshot is
 * refused with a 413 before the save action reads a byte, so this - not
 * `MAX_SNAPSHOT_BYTES` - is what a runner can actually upload, and it is what
 * the restore answer tells the runner so it stops packing past it.
 */
export { MAX_REQUEST_BODY_BYTES }

/** The largest snapshot a runner can save here. */
export const MAX_UPLOAD_SNAPSHOT_BYTES = Math.min(MAX_SNAPSHOT_BYTES, MAX_REQUEST_BODY_BYTES)

/** Where a snapshot's bytes live. Content-addressed, so identical installs share one file. */
export function snapshotBlobKey(repositoryId: number, digest: string): string {
  const clean = String(digest ?? '').toLowerCase()

  return `caches/${repositoryId}/${clean.slice(0, 2)}/${clean.slice(2, 4)}/${clean}`
}

/**
 * What a job's run says about itself, read on the instance.
 *
 * The runner never supplies these. Every one of them is an input to a boundary
 * decision, and a boundary that reads its inputs from the party it is
 * protecting against is decoration.
 */
export async function runFactsFor(jobId: number): Promise<{ facts: RunFacts, repositoryId: number, runId: number } | null> {
  const row: any = await rescue(() => db
    .selectFrom('workflow_jobs')
    .innerJoin('workflow_runs', 'workflow_runs.id', '=', 'workflow_jobs.workflow_run_id')
    .innerJoin('repositories', 'repositories.id', '=', 'workflow_runs.repository_id')
    .select([
      'workflow_runs.id as run_id',
      'workflow_runs.event_ref as event_ref',
      'workflow_runs.trusted as trusted',
      'workflow_runs.pull_request_id as pull_request_id',
      'repositories.id as repository_id',
      'repositories.default_branch as default_branch',
    ])
    .where('workflow_jobs.id', '=', jobId)
    .executeTakeFirst(), null)

  if (!row)
    return null

  return {
    runId: Number(row.run_id),
    repositoryId: Number(row.repository_id),
    facts: {
      ref: String(row.event_ref ?? ''),
      defaultBranch: String(row.default_branch ?? 'main'),
      // Anything other than a true is untrusted. A column that is null because
      // a row predates the flag is not a repository's own code by default.
      trusted: row.trusted === true || row.trusted === 1 || row.trusted === '1',
      pullRequestNumber: Number(row.pull_request_id) || null,
    },
  }
}

export interface RestoreHit {
  id: number
  /** Which scope it actually came from: the run's own, or the default branch. */
  scope: string
  cacheKey: string
  digest: string
  blobKey: string
  sizeBytes: number
  /** True when it came from the run's own scope rather than the fallback. */
  exact: boolean
}

/**
 * The best entry a run may restore for a key, or nothing.
 *
 * "Best" is the run's own scope before the default branch's, and the order
 * comes from `readableScopes` rather than from a sort here - so there is one
 * place that decides what a run may read, and it is the place that also
 * refuses.
 */
export async function findRestorable(
  repositoryId: number,
  facts: RunFacts,
  cacheKey: string,
  /**
   * Prefixes to fall back on, in the author's order, when the key itself misses.
   *
   * This is `actions/cache`'s `restore-keys`, and it is the reason the row keeps
   * the key somebody wrote as well as its hash: `deps-linux-` finding
   * `deps-linux-abc123` is a prefix match, and a hash cannot answer one. A
   * partial hit is the ordinary case for that form - the lockfile moved, and
   * last week's `node_modules` is still most of the answer.
   */
  prefixes: readonly string[] = [],
): Promise<RestoreHit | null> {
  const scopes = readableScopes(facts)

  for (const scope of scopes) {
    const row: any = await rescue(() => db
      .selectFrom('workflow_cache_entries')
      .select(['id', 'scope', 'cache_key', 'digest', 'blob_key', 'size_bytes'])
      .where('repository_id', '=', repositoryId)
      .where('scope', '=', scope)
      .where('cache_key', '=', String(cacheKey))
      .executeTakeFirst(), null)

    if (!row)
      continue

    /*
     * Checked again, against the row that was actually found.
     *
     * The loop only asks for scopes the run may read, so this can only fail if
     * the two disagree - which is exactly the bug worth catching, because the
     * failure mode is a protected branch restoring a fork's bytes and nothing
     * anywhere saying so.
     */
    if (!canRestore(facts, String(row.scope)))
      continue

    return {
      id: Number(row.id),
      scope: String(row.scope),
      cacheKey: String(row.cache_key),
      digest: String(row.digest),
      blobKey: String(row.blob_key ?? snapshotBlobKey(repositoryId, String(row.digest))),
      sizeBytes: Number(row.size_bytes ?? 0),
      exact: String(row.scope) === scopes[0],
    }
  }

  /*
   * The prefixes, after every scope has been asked for the exact key.
   *
   * Order is the author's prefixes outermost and the scopes within, because
   * `restore-keys` is a ranked list: their first prefix beating their second
   * matters more than this branch beating the default one, which is what the
   * form means by writing them in order.
   */
  for (const prefix of prefixes) {
    const clean = String(prefix ?? '').trim()

    // An empty prefix matches every entry in the repository, which is
    // `restore-keys: ""` asking for whatever happens to be lying around.
    if (!clean)
      continue

    for (const scope of scopes) {
      const row: any = await rescue(() => db
        .selectFrom('workflow_cache_entries')
        .select(['id', 'scope', 'cache_key', 'digest', 'blob_key', 'size_bytes', 'label'])
        .where('repository_id', '=', repositoryId)
        .where('scope', '=', scope)
        .where('label', 'like', `${clean.replace(/[%_]/g, character => `\\${character}`)}%`)
        // The newest, because a prefix match is "something close enough" and
        // the most recent is the closest thing to what this run would build.
        .orderBy('id', 'desc')
        .executeTakeFirst(), null)

      if (!row || !canRestore(facts, String(row.scope)))
        continue

      return {
        id: Number(row.id),
        scope: String(row.scope),
        cacheKey: String(row.cache_key),
        digest: String(row.digest),
        blobKey: String(row.blob_key ?? snapshotBlobKey(repositoryId, String(row.digest))),
        sizeBytes: Number(row.size_bytes ?? 0),
        // Never exact: a prefix match is by definition not the key asked for,
        // and a caller told otherwise would skip the save that refreshes it.
        exact: false,
      }
    }
  }

  return null
}

/** Record that an entry was restored, for the collector and for the run view. */
export async function markRestored(id: number): Promise<void> {
  const row: any = await rescue(() => db
    .selectFrom('workflow_cache_entries')
    .select(['restores'])
    .where('id', '=', id)
    .executeTakeFirst(), null)

  await rescue(() => db
    .updateTable('workflow_cache_entries')
    .set({ last_used_at: new Date().toISOString(), restores: Number(row?.restores ?? 0) + 1 })
    .where('id', '=', id)
    .execute(), null)
}

export interface SaveInput {
  repositoryId: number
  facts: RunFacts
  cacheKey: string
  digest: string
  sizeBytes: number
  body: ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>
  workflowRunId?: number | null
  /** The key an author wrote, when this came from the `actions/cache` form. */
  label?: string | null
  /** The scope the runner believes it has, checked rather than believed. */
  claimedScope?: string | null
}

export interface SaveOutcome {
  ok: boolean
  reason: string
  /** True when an entry for this scope and key was already there. */
  duplicate: boolean
  scope?: string
}

/**
 * Store a snapshot for the scope the run is actually entitled to.
 *
 * The runner may name a scope and it is not believed: the answer comes from the
 * run row on this instance, and a runner asking for anything else is refused.
 * That refusal is the whole security boundary, so it happens before the bytes
 * are read rather than after they are stored.
 */
export async function saveSnapshot(input: SaveInput): Promise<SaveOutcome> {
  const scope = writableScope(input.facts)

  if (input.claimedScope && !canSave(input.facts, input.claimedScope))
    return { ok: false, duplicate: false, reason: `this run may only write to ${scope}` }

  if (!Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0)
    return { ok: false, duplicate: false, reason: 'a snapshot needs a size' }

  if (input.sizeBytes > MAX_SNAPSHOT_BYTES)
    return { ok: false, duplicate: false, reason: `a snapshot may not exceed ${MAX_SNAPSHOT_BYTES} bytes` }

  if (!/^[0-9a-f]{64}$/.test(String(input.digest)))
    return { ok: false, duplicate: false, reason: 'a snapshot is addressed by its sha-256' }

  const existing: any = await rescue(() => db
    .selectFrom('workflow_cache_entries')
    .select(['id'])
    .where('repository_id', '=', input.repositoryId)
    .where('scope', '=', scope)
    .where('cache_key', '=', String(input.cacheKey))
    .executeTakeFirst(), null)

  /*
   * Already there, and answered as done.
   *
   * Delivery is at-least-once, so a runner that did not hear the answer sends
   * the snapshot again - and the second upload is the same bytes under the same
   * key. Treating it as a conflict would make a correct runner retry forever;
   * overwriting would spend the transfer to reach the state it is already in.
   */
  if (existing)
    return { ok: true, duplicate: true, reason: 'already stored', scope }

  /*
   * The digest is computed here, never taken from the runner.
   *
   * The blob is addressed by it and written first-come: a later save of the
   * same digest finds the blob there and keeps it. Believing the header let a
   * job store any bytes under a digest it chose - one the default branch would
   * produce later - and every run restoring that key afterwards unpacked what
   * the job planted, on whatever scope trusted it.
   */
  const bytes = await bytesOf(input.body)

  if (bytes.byteLength !== Math.round(input.sizeBytes))
    return { ok: false, duplicate: false, reason: 'the snapshot is not the size it was sent as' }

  if (new Bun.CryptoHasher('sha256').update(bytes).digest('hex') !== String(input.digest))
    return { ok: false, duplicate: false, reason: 'the snapshot does not match its sha-256' }

  const store = await blobStore()
  const key = snapshotBlobKey(input.repositoryId, input.digest)

  /*
   * The bytes first, the row second.
   *
   * That order leaves a snapshot in the store that no row points at when this
   * dies in between - which the collector removes as unreferenced. The other
   * order leaves a row pointing at nothing, which is a restore that fails on a
   * machine somebody is waiting for.
   */
  const already = await store.stat(key).catch(() => null)

  if (!already)
    await store.put(key, bytes)

  try {
    await db
      .insertInto('workflow_cache_entries')
      .values({
        repository_id: input.repositoryId,
        scope,
        cache_key: String(input.cacheKey),
        label: input.label ? String(input.label).slice(0, 512) : null,
        digest: String(input.digest),
        blob_key: key,
        size_bytes: Math.round(input.sizeBytes),
        last_used_at: new Date().toISOString(),
        restores: 0,
        workflow_run_id: input.workflowRunId ?? null,
      })
      .execute()
  }
  catch (error) {
    // Two runs of the same branch finishing their install together is ordinary,
    // and the unique index is what makes the race harmless rather than a check
    // both of them passed.
    if (isUniqueViolation(error))
      return { ok: true, duplicate: true, reason: 'stored by another run first', scope }

    throw error
  }

  return { ok: true, duplicate: false, reason: 'stored', scope }
}

/**
 * A snapshot's bytes, whatever shape they arrived in.
 *
 * Held whole because they have to be hashed before they are stored, and the
 * request that carried them was already bounded by `MAX_REQUEST_BODY_BYTES`.
 */
async function bytesOf(body: SaveInput['body']): Promise<Uint8Array> {
  if (body instanceof Uint8Array)
    return body

  if (body instanceof ArrayBuffer)
    return new Uint8Array(body)

  return new Uint8Array(await new Response(body).arrayBuffer())
}
