/**
 * Where a job's output files live, and the rules about them.
 *
 * An artifact is what a run produces and a person collects afterwards: a
 * binary, a coverage report, a screenshot of a failing test. It is not a
 * dependency cache, and the two are kept apart deliberately - a cache is an
 * optimisation the instance may drop at any moment, an artifact is a thing
 * somebody is going to ask for by name in three weeks.
 *
 * ## Content-addressed, and what that buys
 *
 * The path is the digest: `storage/artifacts/{aa}/{bb}/{sha256}`. Three
 * consequences, and the third is the reason:
 *
 * - **Two identical uploads are one file.** A matrix of eight jobs publishing
 *   the same binary costs one copy, and a re-run that produces byte-identical
 *   output costs nothing at all.
 * - **The name is metadata, not a path.** An artifact called
 *   `../../config/app.ts` is a row with an odd name, not a write outside the
 *   directory - the filename never touches the filesystem.
 * - **A download can be checked.** The digest is what the row is keyed on, so a
 *   client can verify what it got against what it asked for, and a corrupted
 *   file cannot masquerade as the real one.
 *
 * ## Expiry is a promise, not a cleanup
 *
 * Every artifact carries the moment it stops being available, decided when it
 * is uploaded rather than when somebody gets round to sweeping. A reader is
 * told the date; the sweep is how the disk follows, not how the rule is
 * defined. That order matters: a policy that only exists in a cron job is a
 * policy nobody can quote.
 */

/** Root of every artifact on disk, relative to the project. */
export const ARTIFACT_ROOT = 'storage/artifacts'

/**
 * The most one artifact may be.
 *
 * Enforced on the way in, not by a sweep afterwards: a runner streaming forever
 * is not stopped by a policy that runs tomorrow, it fills the disk tonight.
 * Generous enough for a built binary, small enough that nobody mistakes this
 * for a package registry.
 */
export const MAX_ARTIFACT_BYTES = 500 * 1024 * 1024

/** And the most one run may hold, so a matrix cannot go around the ceiling. */
export const MAX_RUN_ARTIFACT_BYTES = 2 * 1024 * 1024 * 1024

/**
 * The most one request body may carry to this instance.
 *
 * Bun's default `maxRequestBodySize`, which the Stacks server does not raise:
 * a larger body is refused with a bare 413 before any action reads a byte. The
 * cache's snapshot ceiling is bound by the same number, and reads it from here.
 */
export const MAX_REQUEST_BODY_BYTES = 128 * 1024 * 1024

/**
 * The largest artifact a runner can actually upload here.
 *
 * `MAX_ARTIFACT_BYTES` is what the store will hold and what a download is
 * bounded by; this is what gets through the front door. Advertising the first
 * as the upload limit promised 500 MB to a runner whose upload was refused at
 * 128 MB by a server that never said why.
 */
export const MAX_UPLOAD_ARTIFACT_BYTES = Math.min(MAX_ARTIFACT_BYTES, MAX_REQUEST_BODY_BYTES)

/**
 * How long an artifact lives when nobody says otherwise.
 *
 * Ninety days is the same figure the large forges settled on, and the reason is
 * not arbitrary: it covers a release cycle and a bisect through one, and it is
 * short enough that a busy instance's disk is bounded by something other than
 * hope.
 */
export const DEFAULT_RETENTION_DAYS = 90

/** The longest an uploader may ask for. Beyond this it is a package, not an artifact. */
export const MAX_RETENTION_DAYS = 400

/**
 * Where a digest lives on disk.
 *
 * Two levels of fan-out, which keeps any one directory to a few thousand
 * entries - it matters on filesystems that walk a directory linearly to open a
 * file in it, and a busy instance produces a lot of these.
 */
export function artifactPath(digest: string): string {
  const clean = String(digest ?? '').trim().toLowerCase()

  // Guarded rather than trusted. This value ends up in a path, and a digest is
  // only ever 64 hex characters - anything else is either a bug or an attempt.
  if (!/^[0-9a-f]{64}$/.test(clean))
    throw new Error('An artifact digest must be 64 hexadecimal characters')

  return `${ARTIFACT_ROOT}/${clean.slice(0, 2)}/${clean.slice(2, 4)}/${clean}`
}

/**
 * The blob-store key for a digest.
 *
 * The same two-level fan-out as the path above, which keeps the local driver's
 * layout identical to what it has always been - an instance that adopts the
 * store finds its existing artifacts exactly where they were, rather than
 * needing a migration to move a hundred gigabytes sideways.
 *
 * Derivable from the digest, and stored on the row anyway (`blob_key`).
 * Content addressing means the derivation is stable *today*; a row that
 * records where its bytes actually went keeps working after a prefix changes,
 * after a move to object storage, and for anything written by a version that
 * derived it differently. The derivation is the fallback, not the truth.
 */
export function artifactKey(digest: string): string {
  const clean = String(digest ?? '').trim().toLowerCase()

  if (!/^[0-9a-f]{64}$/.test(clean))
    throw new Error('An artifact digest must be 64 hexadecimal characters')

  return `artifacts/${clean.slice(0, 2)}/${clean.slice(2, 4)}/${clean}`
}

/**
 * The key to read a stored artifact from, given whatever the row says.
 *
 * A row written before `blob_key` existed has none, and its bytes are at the
 * derived key - so the derivation is the fallback rather than an error. One
 * function so the four readers cannot each get the precedence subtly wrong,
 * which is exactly how half a codebase ends up reading a column the other half
 * does not write.
 */
export function artifactKeyFor(row: { blob_key?: unknown, digest?: unknown }): string {
  const recorded = String(row?.blob_key ?? '').trim()

  return recorded.length > 0 ? recorded : artifactKey(String(row?.digest ?? ''))
}

/** The digest of some bytes, in the form everything here expects. */
export function digestOf(bytes: Uint8Array | ArrayBuffer): string {
  return new Bun.CryptoHasher('sha256').update(bytes as any).digest('hex')
}

/**
 * The name an artifact is listed under.
 *
 * Kept close to what the uploader sent, because they will look for it by that
 * name, and *not* used as a path - so the sanitising here is about being
 * readable rather than about safety. Safety comes from the digest being the
 * only thing that reaches the filesystem.
 *
 * Empty after cleaning is a name, not an error: `artifact` is what every forge
 * calls the one nobody named.
 */
function cleanArtifactName(sent: unknown): string {
  const cleaned = String(sent ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[/\\]/g, '-')
    .trim()

  return cleaned || 'artifact'
}

export function artifactName(sent: unknown): string {
  return cleanArtifactName(sent).slice(0, 200)
}

/** Automatic files belong to the producing job, including each matrix copy. */
export function collectedArtifactName(jobId: number, file: string): string {
  if (!Number.isSafeInteger(jobId) || jobId <= 0)
    throw new Error('A collected artifact requires its producing job')
  const prefix = `job-${jobId}-`
  const path = cleanArtifactName(file)
  if (prefix.length + path.length <= 200) return prefix + path
  // Preserve identity before shortening a long path, and keep its extension.
  const digest = digestOf(new TextEncoder().encode(path)).slice(0, 32)
  return `${prefix}${digest}-${path.slice(-(200 - prefix.length - digest.length - 1))}`
}

export interface RetentionInput {
  /** What the uploader asked for, in days. Absent means the default. */
  requestedDays?: number | null
  /** The instance's own maximum, when it has been lowered. */
  maximumDays?: number
  now?: Date
}

/**
 * When an artifact stops being available.
 *
 * The uploader may ask for less than the default and may not ask for more than
 * the instance allows. Asking for more is answered by clamping rather than by
 * refusing: the upload has already happened by the time this is decided, and
 * losing somebody's build output over a number they typed would be a poor
 * trade for a policy they can read in the response.
 */
export function expiresAt(input: RetentionInput = {}): { at: string, days: number } {
  const now = input.now ?? new Date()
  const maximum = Math.min(Math.max(1, Math.floor(input.maximumDays ?? MAX_RETENTION_DAYS)), MAX_RETENTION_DAYS)

  const asked = Number(input.requestedDays)
  const days = Number.isFinite(asked) && asked > 0
    ? Math.min(Math.floor(asked), maximum)
    : Math.min(DEFAULT_RETENTION_DAYS, maximum)

  return {
    at: new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString(),
    days,
  }
}

export type CeilingVerdict =
  | { ok: true }
  | { ok: false, reason: string }

/**
 * Whether these bytes may be stored at all.
 *
 * Both ceilings, because one without the other is not a ceiling: a per-artifact
 * limit alone is walked around by a matrix of fifty jobs each uploading just
 * under it, and a per-run limit alone lets one upload take the whole budget
 * before anything else has a chance.
 *
 * The message says the number, because a refusal a runner cannot act on is a
 * refusal that becomes a support question.
 */
export function withinCeilings(bytes: number, runTotal: number): CeilingVerdict {
  if (!Number.isFinite(bytes) || bytes <= 0)
    return { ok: false, reason: 'An artifact needs a body' }

  if (bytes > MAX_UPLOAD_ARTIFACT_BYTES)
    return { ok: false, reason: `An artifact may be at most ${megabytes(MAX_UPLOAD_ARTIFACT_BYTES)}; this one is ${megabytes(bytes)}` }

  if (runTotal + bytes > MAX_RUN_ARTIFACT_BYTES)
    return { ok: false, reason: `A run may hold at most ${megabytes(MAX_RUN_ARTIFACT_BYTES)} of artifacts; this one already holds ${megabytes(runTotal)}` }

  return { ok: true }
}

/** `12 MB`, in the units a person reads. */
export function megabytes(bytes: number): string {
  const mb = bytes / (1024 * 1024)

  if (mb >= 1024)
    return `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} GB`

  return mb >= 1 ? `${mb.toFixed(mb < 10 ? 1 : 0)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/**
 * Whether a stored blob is still referenced by anything.
 *
 * Content addressing means one file can back many rows, so deleting the file
 * when a row expires would take the artifact out from under every other run
 * that produced identical bytes. The blob goes when the last row does.
 */
export function isOrphaned(referenceCount: number): boolean {
  return referenceCount <= 0
}
