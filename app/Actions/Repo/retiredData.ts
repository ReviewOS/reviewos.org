/**
 * What a deleted repository leaves in the blob store, and when it goes.
 *
 * Deleting a repository moves its bare directory to `storage/repos-deleted`,
 * and the nightly maintenance job removes it once the retention window has
 * passed. Everything else the repository had was keyed somewhere that sweep
 * never looked:
 *
 * - its LFS objects, moved to `lfs-deleted/{owner}/{name}.{ms}` beside nothing
 *   that serves them, and then kept for ever;
 * - its pack cache (`packs/{id}/`), archive cache (`archives/{id}/`), and its
 *   write-ahead log bundles and checkpoints (`wal/{id}/`), which nothing
 *   touched at all.
 *
 * So a deleted repository was recoverable for thirty days and billed for the
 * rest of the instance's life, and on an object store that bills by the byte
 * the second half is the one anybody notices.
 *
 * ## Why the id is written down
 *
 * The caches are keyed by repository id, and by the time the sweep runs the
 * row is long gone - the retired directory's name says owner, name and when,
 * and not which id. So the delete leaves a small marker in the retired
 * directory naming the id, and the sweep reads it back before removing the
 * directory. A retired directory with no marker (one retired before this
 * existed) has its directory removed exactly as before and its blobs left
 * where they are, because guessing an id is how one repository's data gets
 * deleted on behalf of another.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { db } from '@stacksjs/database'
import type { BlobStore } from '../Git/blobs'
import { retiredLfsDeletedAt } from '../Git/lfs'

/** The marker's file name, inside the retired bare repository. git ignores files it does not know. */
export const RETIRED_MARKER = 'reviewos-deleted.json'

export interface RetiredMarker {
  repositoryId: number
  owner: string
  name: string
  deletedAt: string
  /** Whether the bare repository was on this node's disk when it was deleted. */
  onDisk: boolean
}

/**
 * Leave the marker in a retired directory, creating the directory if the
 * repository had none on this node.
 *
 * The second case is a repository whose bytes live only in the blob store - a
 * node that never materialized it served the delete. There is nothing to move
 * aside, but its checkpoints and log are still the only copy of it, and a
 * directory holding just the marker is what lets the same retention sweep
 * find them and remove them when the window closes.
 */
export async function markRetired(directory: string, marker: RetiredMarker): Promise<void> {
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, RETIRED_MARKER), `${JSON.stringify(marker, null, 2)}\n`, 'utf8')
}

/** The marker a retired directory carries, or null when it has none or it is unreadable. */
export async function readRetiredMarker(directory: string): Promise<RetiredMarker | null> {
  try {
    const parsed = JSON.parse(await readFile(join(directory, RETIRED_MARKER), 'utf8'))
    const id = Number(parsed?.repositoryId)

    if (!Number.isSafeInteger(id) || id <= 0)
      return null

    return { ...parsed, repositoryId: id }
  }
  catch {
    return null
  }
}

/**
 * Every blob-store prefix keyed by one repository's id.
 *
 * Listed here, in one place, so that a new per-repository cache is one line to
 * add rather than another thing a deleted repository leaves behind. The WAL
 * prefix includes its checkpoints (`wal/{id}/checkpoints/`).
 */
export function repositoryBlobPrefixes(repositoryId: number): string[] {
  return [`packs/${repositoryId}`, `archives/${repositoryId}`, `wal/${repositoryId}`]
}

/**
 * Remove everything under a deleted repository's id.
 *
 * Refuses when a live repository has that id. Ids are not reused by any engine
 * this runs on in its default configuration, but the cost of being wrong about
 * that is deleting a live repository's write-ahead log, and one query is a
 * cheap price for never finding out.
 */
export async function purgeRepositoryBlobs(store: BlobStore, repositoryId: number): Promise<{ removed: number, failed: number, refused: boolean }> {
  const live = await db
    .selectFrom('repositories')
    .select(['id'])
    .where('id', '=', repositoryId)
    .executeTakeFirst()

  if (live)
    return { removed: 0, failed: 0, refused: true }

  let removed = 0
  let failed = 0

  for (const prefix of repositoryBlobPrefixes(repositoryId)) {
    const listed = await store.list(prefix).catch(() => null)

    if (!listed) {
      failed += 1
      continue
    }

    for (const { key } of listed) {
      // `packs/12` is a string prefix of `packs/123/...` on a driver that
      // lists by string prefix, so the separator is checked, not assumed.
      if (!key.startsWith(`${prefix}/`))
        continue

      try {
        await store.delete(key)
        removed += 1
      }
      catch {
        failed += 1
      }
    }
  }

  return { removed, failed, refused: false }
}

/**
 * Remove retired LFS objects past the retention window.
 *
 * The same window as the retired bare repositories, because the two are the
 * two halves of one deleted repository: an operator who moves a repository
 * back inside the window wants its large files back too, and after it neither
 * is anybody's.
 *
 * A retired prefix whose name does not end in a timestamp is left alone, for
 * the reason `expiredRetirements` leaves an unrecognised directory alone: the
 * bytes in here are the last copy, and anything unexpected is a reason for a
 * person to look.
 */
export async function sweepRetiredLfs(
  store: BlobStore,
  options: { nowMs?: number, retentionDays: number, dryRun?: boolean },
): Promise<{ lfsRemoved: number, lfsKept: number, lfsObjectsRemoved: number }> {
  const cutoff = (options.nowMs ?? Date.now()) - options.retentionDays * 24 * 60 * 60 * 1000
  const listed = await store.list('lfs-deleted').catch(() => [])

  // One retired repository is `lfs-deleted/{owner}/{name}.{ms}`, and every
  // object under it shares that three-segment prefix.
  const retired = new Map<string, string[]>()

  for (const { key } of listed) {
    const parts = key.split('/')

    if (parts.length < 4 || parts[0] !== 'lfs-deleted')
      continue

    const prefix = parts.slice(0, 3).join('/')
    retired.set(prefix, [...(retired.get(prefix) ?? []), key])
  }

  let lfsRemoved = 0
  let lfsKept = 0
  let lfsObjectsRemoved = 0

  for (const [prefix, keys] of retired) {
    const deletedAt = retiredLfsDeletedAt(prefix.split('/')[2]!)

    if (deletedAt === null || deletedAt > cutoff) {
      lfsKept += 1
      continue
    }

    lfsRemoved += 1

    if (options.dryRun)
      continue

    for (const key of keys) {
      try {
        await store.delete(key)
        lfsObjectsRemoved += 1
      }
      catch {
        // Left for the next night: the prefix is still past the window then.
      }
    }
  }

  return { lfsRemoved, lfsKept, lfsObjectsRemoved }
}
