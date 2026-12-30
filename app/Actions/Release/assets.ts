import type { BlobStore } from '../Git/blobs'
import type { MalwarePolicy, MalwareScanner } from '../Security/malware'
import { MalwareDetectedError, normalizeMalwarePolicy, scanMalwareStream } from '../Security/malware'

/**
 * Files attached to a release: a built binary, a checksum file, a signature.
 *
 * The rules are simpler than the ones for an issue attachment, and deliberately
 * stricter. An attachment is often a screenshot somebody wants to see inline,
 * so that module has to decide which types are safe to render. A release asset
 * is never rendered: it is a compiled artefact that somebody downloads and
 * runs. So there is no allowlist to get wrong and no inline case to reason
 * about - **every asset is served as an opaque download**, whatever it is
 * called and whatever it claims to be.
 *
 * Not the source archive. That one is generated on demand by `git archive` from
 * the tag, so it cannot drift from the tag it claims to be and costs no
 * storage. What lives here is what could not be produced from the repository.
 */

/** Where the bytes live, relative to the project. */
export const ASSET_ROOT = 'storage/release-assets'

/**
 * How large one asset may be.
 *
 * Far larger than an issue attachment, because the thing people attach to a
 * release is a compiled binary and a small one of those is fifty megabytes.
 * Still bounded: an unbounded upload endpoint is a disk-filling endpoint, and
 * the answer for something genuinely larger is a package registry rather than a
 * bigger number here.
 */
export const MAX_ASSET_BYTES = 2 * 1024 * 1024 * 1024

/**
 * A key: 32 hex characters from the system's random source.
 *
 * Long enough that it cannot be found by trying, which matters because the key
 * is the whole name of the file on disk. It is not, on its own, the access
 * control - that is the visibility check in the serving action.
 */
export function newAssetKey(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('hex')
}

/** Whether a string could be a key this module generated. */
export function isAssetKey(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value)
}

/**
 * Where a key's bytes are.
 *
 * Rejects anything that is not a key rather than sanitizing it, so nothing
 * derived from a URL can name a path. There is nothing to escape: a key is 32
 * hex characters or it is not a key.
 *
 * Fanned out two levels, because a popular project publishes a dozen assets per
 * release and a directory with a hundred thousand entries in it is a directory
 * every tool is slow to list.
 */
export function assetPath(key: string): string | null {
  if (!isAssetKey(key))
    return null

  return `${ASSET_ROOT}/${key.slice(0, 2)}/${key.slice(2, 4)}/${key}`
}

/**
 * The blob-store key for an asset.
 *
 * The same fan-out as the path, minus the `storage/` the store's own root
 * supplies - so a local instance keeps every asset exactly where it already
 * is, and only the code that reaches them changes.
 */
export function assetBlobKey(key: string): string | null {
  if (!isAssetKey(key))
    return null

  return `release-assets/${key.slice(0, 2)}/${key.slice(2, 4)}/${key}`
}

/**
 * The key to read an asset from, given what the row stored.
 *
 * `release_assets.storage_path` holds a full relative path on every row
 * written so far (`storage/release-assets/aa/bb/key`), and a store key on rows
 * written from now on. Both are accepted, because a column that means two
 * things is exactly the situation where each reader inventing its own guess
 * produces a feature that works for new rows and 404s for old ones.
 */
export function assetKeyFrom(storagePath: unknown): string | null {
  const value = String(storagePath ?? '').trim()

  if (value.length === 0)
    return null

  // The legacy shape: strip the store root the driver now supplies itself.
  if (value.startsWith('storage/'))
    return value.slice('storage/'.length)

  return value
}

/**
 * The name an asset is downloaded as.
 *
 * Kept close to what was uploaded, because the name of a release binary is
 * meaningful - `checkout-linux-amd64.tar.gz` says which one to take - but it is
 * a stranger's text going into a header and into a filesystem, so anything that
 * is not an ordinary filename character is dropped rather than escaped.
 */
export function assetName(original: string): string | null {
  const base = String(original ?? '')
    .split(/[\\/]/)
    .pop()!
    .replace(/[^\w.+\- ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)

  // A leading dot hides the file, and a name that is only dots is not a name.
  const cleaned = base.replace(/^\.+/, '')

  return cleaned || null
}

/**
 * SHA-256 of the bytes, hex.
 *
 * Recorded on upload so a download can be checked without trusting the
 * transport, and so an asset that was replaced can be told from one that was
 * not. Published next to the file, which is the only reason a checksum is worth
 * anything: a checksum nobody can see is a checksum nobody can check.
 */
export function checksumOf(bytes: Uint8Array): string {
  return new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
}

export type AssetRejection = { ok: false, error: string, status: number }

export type AssetDecision =
  | { ok: true, name: string, bytes: number }
  | AssetRejection

/**
 * Whether an upload may be stored, and under what name.
 *
 * The size is checked against what actually arrived rather than against a
 * declared length: a `Content-Length` is a claim, and the bytes are the fact.
 */
export function decideAsset(originalName: string, byteLength: number): AssetDecision {
  const name = assetName(originalName)

  if (!name)
    return { ok: false, error: 'That file name cannot be used', status: 422 }

  if (!Number.isSafeInteger(byteLength))
    return { ok: false, error: 'That file size is invalid', status: 422 }

  if (byteLength <= 0)
    return { ok: false, error: 'That file is empty', status: 422 }

  if (byteLength > MAX_ASSET_BYTES)
    return { ok: false, error: `A release asset may be at most ${Math.floor(MAX_ASSET_BYTES / (1024 * 1024))} MB`, status: 413 }

  return { ok: true, name, bytes: byteLength }
}

/** What decides how an asset may be cached. */
export interface AssetCacheOptions {
  /** Whether the repository is public. Anything else is cached privately. */
  shared?: boolean
  /** The stored sha256 of the bytes, for an `ETag`. */
  checksum?: string | null
}

/**
 * How long a browser or a shared cache may reuse an asset without asking.
 *
 * Short, because the URL is not the content. It names a tag and a file name,
 * and a release that is deleted and re-created under the same tag - the
 * ordinary fix for a botched release - serves different bytes at the same
 * address. With the old `max-age=31536000, immutable` anybody who downloaded
 * the botched file kept getting it for a year, with no request ever reaching
 * this server to say otherwise.
 */
export const ASSET_MAX_AGE_SECONDS = 300

/**
 * How an asset is served.
 *
 * One shape for everything, which is the whole point. A release asset is a
 * stranger's file and it is never rendered, so it goes out as an opaque
 * download with `nosniff` - the same rule the raw file endpoint follows, minus
 * the inline case that endpoint needs and this one does not.
 *
 * `private` unless the repository is public. The old `public` on every asset
 * told a CDN or a corporate proxy it could keep a private repository's binary
 * and hand it to the next person who asked for the URL, after this action had
 * checked the first requester's access and before it could check anyone
 * else's. The safe answer is the default: a caller that does not say the
 * repository is public gets `private`.
 */
export function assetHeaders(name: string, size: number, options: AssetCacheOptions = {}): Record<string, string> {
  const checksum = String(options.checksum ?? '').trim().toLowerCase()

  return {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${headerSafe(name)}"`,
    'Content-Length': String(size),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': `${options.shared ? 'public' : 'private'}, max-age=${ASSET_MAX_AGE_SECONDS}`,
    // The digest of the bytes, so a revalidation can tell "same file" from "a
    // re-created release with a new file under the old name".
    ...(/^[0-9a-f]{64}$/.test(checksum) ? { ETag: `"${checksum}"` } : {}),
  }
}

/** A name that cannot break out of a quoted header value. */
function headerSafe(name: string): string {
  return [...name]
    .filter(character => character >= ' ' && character !== '"' && character !== '\\')
    .join('')
    .slice(0, 200) || 'download'
}

export interface StoreAssetUploadOptions {
  policy?: MalwarePolicy
  scanner?: MalwareScanner
  name?: string
  repositoryId?: number | null
  onWarning?: (detail: { name?: string, signature: string, reason: string }) => void
}

/** Validate actual streamed bytes, hash incrementally, and scan for malware while streaming. */
export async function storeAssetUpload(
  store: BlobStore,
  key: string,
  file: Pick<File, 'size' | 'stream'>,
  options: StoreAssetUploadOptions = {},
): Promise<string> {
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_ASSET_BYTES)
    throw new Error('Invalid upload size')

  const policy = normalizeMalwarePolicy(options.policy)
  const hash = new Bun.CryptoHasher('sha256')
  let received = 0

  // Tee chunks into the streaming malware scanner concurrently with store.put
  // so large release binaries are scanned incrementally without buffering the
  // entire file in memory.
  let scanController!: ReadableStreamDefaultController<Uint8Array>
  let scanStreamClosed = false
  const scanReadable = new ReadableStream<Uint8Array>({
    start(controller) {
      scanController = controller
    },
    cancel() {
      scanStreamClosed = true
    },
  })
  const scanPromise = scanMalwareStream(
    scanReadable,
    { surface: 'release-asset', name: options.name, repositoryId: options.repositoryId ?? null },
    options.scanner,
  )

  async function* upload() {
    try {
      for await (const chunk of file.stream()) {
        received += chunk.byteLength
        if (received > file.size)
          throw new Error('Upload exceeded its declared size')
        hash.update(chunk)
        if (!scanStreamClosed) {
          try {
            scanController.enqueue(chunk)
          }
          catch {
            scanStreamClosed = true
          }
        }
        yield chunk
      }
      if (received !== file.size)
        throw new Error('Upload did not match its declared size')
      if (!scanStreamClosed) {
        scanStreamClosed = true
        try {
          scanController.close()
        }
        catch {}
      }
    }
    catch (err) {
      if (!scanStreamClosed) {
        scanStreamClosed = true
        try {
          scanController.error(err)
        }
        catch {}
      }
      throw err
    }
  }

  let written: { size: number }
  try {
    written = await store.put(key, upload())
  }
  catch (err) {
    // Wait for scanPromise to settle to avoid unhandled rejections.
    await scanPromise.catch(() => {})
    throw err
  }

  const verdict = await scanPromise
  if (!verdict.clean) {
    if (policy === 'warn') {
      options.onWarning?.({ name: options.name, signature: verdict.signature, reason: verdict.reason })
    }
    else {
      await store.delete(key).catch(() => {})
      throw new MalwareDetectedError(verdict.signature, `Release asset refused: ${verdict.reason}`)
    }
  }

  if (written.size !== received) {
    await store.delete(key).catch(() => {})
    throw new Error('Stored upload size differs')
  }
  return hash.digest('hex')
}

/**
 * Where every asset of a set of releases is stored, read before their rows go.
 *
 * Asked first because afterwards there is nothing to ask: the rows are the
 * only record of which keys in the store were whose.
 */
export async function assetPathsOf(where: { releaseId?: number, repositoryId?: number }): Promise<string[]> {
  const { db } = await import('@stacksjs/database')

  let query: any = db.selectFrom('release_assets').select(['release_assets.storage_path as storage_path'])

  if (where.releaseId)
    query = query.where('release_assets.release_id', '=', where.releaseId)
  else if (where.repositoryId)
    query = query.innerJoin('releases', 'releases.id', '=', 'release_assets.release_id').where('releases.repository_id', '=', where.repositoryId)
  else
    return []

  const rows = await query.execute()

  return rows.map((row: any) => String(row.storage_path ?? '')).filter((path: string) => path.length > 0)
}

/**
 * Remove the bytes of assets whose rows have already gone.
 *
 * Deleting a release, or the repository it belonged to, removed the rows and
 * left every binary in the store, with nothing pointing at it and no sweep that
 * would ever find it: storage that only grew, holding files their owner had
 * deleted. Called after the rows are gone, never before - a failure between the
 * two then leaves an unreachable file rather than a release whose download
 * answers 404. Best effort for the same reason, and the count says how many
 * went.
 */
export async function removeAssetBlobs(storagePaths: readonly string[], store?: BlobStore): Promise<number> {
  if (storagePaths.length === 0)
    return 0

  const target = store ?? await (await import('../Git/blobs')).blobStore()
  let removed = 0

  for (const path of storagePaths) {
    const key = assetKeyFrom(path)
    if (!key)
      continue

    try {
      await target.delete(key)
      removed += 1
    }
    catch {
      // One file the store would not delete is not a reason to keep the rest.
    }
  }

  return removed
}
