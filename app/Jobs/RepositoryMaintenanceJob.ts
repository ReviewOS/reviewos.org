import { Job } from '@stacksjs/queue'
import { log } from '@stacksjs/logging'
import { readdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { runGit } from '../Actions/Git/git'
import { repositoryPath } from '../Actions/Git/storage'
import { blobStore } from '../Actions/Git/blobs'
import type { BlobStore } from '../Actions/Git/blobs'
import { ownerHandleFor } from '../Actions/Repo/owner'
import { purgeRepositoryBlobs, readRetiredMarker, sweepRetiredLfs } from '../Actions/Repo/retiredData'
import { DELETED_DIRECTORY } from '../Actions/Repo/settings'
import { changedPathArguments, expiredRetirements, needsPacking, packArguments, RETENTION_DAYS } from '../Actions/Repo/retention'
import { measure, recordSize } from '../Actions/Repo/size'
import { rescue } from '@stacksjs/error-handling'

/**
 * Keep the repositories on disk in a state worth cloning, and let go of the
 * ones nobody came back for.
 *
 * Two jobs in one because they are the same visit to the same directory once a
 * night, and splitting them would mean two schedules to keep in step.
 *
 * **Packing.** A push smaller than `transfer.unpackLimit` arrives as loose
 * objects, so a repository that people actually use accumulates them far faster
 * than a working copy somebody commits to by hand - and every loose object is a
 * separate file a clone has to read. `git gc` is what turns thousands of them
 * into one packfile.
 *
 * **Path history.** Every repository, packed or not, gets changed-path filters
 * in its commit-graph, which is what keeps a file's history page from reading
 * every tree in the repository (#19). See `changedPathArguments`.
 *
 * **Retention.** Deleting a repository moves it aside with a timestamp rather
 * than unlinking it, which is only a kindness if something eventually removes
 * them; otherwise the disk fills with repositories nobody can see. Thirty days
 * is longer than a holiday, which is the case that matters: somebody deletes
 * the wrong thing on a Friday and finds out when they get back.
 *
 * Nothing here fails the job for one repository. A repository that cannot be
 * packed is a repository that still works, and the rest of them still want
 * their turn.
 */
export default new Job({
  name: 'RepositoryMaintenanceJob',
  description: 'Pack repositories that need it, and remove deletions past the retention window',
  queue: 'git',
  tries: 1,

  async handle(payload: { retentionDays?: number, dryRun?: boolean } = {}) {
    const retentionDays = Number(payload?.retentionDays ?? RETENTION_DAYS)
    const dryRun = Boolean(payload?.dryRun)

    const packed = await packRepositories(dryRun)
    const store = await blobStore()
    const swept = await sweepDeletions(retentionDays, dryRun, store)
    // The large files of the same deletions, on the same window: they were
    // moved to `lfs-deleted/` beside the bare repository and nothing removed
    // them, so every deleted repository's LFS objects were kept for ever.
    const lfs = await sweepRetiredLfs(store, { retentionDays, dryRun })

    return { ok: true, ...packed, ...swept, ...lfs, retentionDays, dryRun }
  },
})

/**
 * Pack every repository that has accumulated enough loose material to be worth
 * it, and record what it weighs afterwards.
 *
 * Measured first rather than running `gc --auto` on everything: `--auto`
 * decides with git's own thresholds, which are tuned for a person's working
 * copy, and running it across every repository on the instance means spawning
 * git once per repository to be told there is nothing to do. One
 * `count-objects` is cheaper and answers the question this job is asking.
 */
async function packRepositories(dryRun: boolean): Promise<{ examined: number, packed: number, indexed: number }> {
  const rows = await rescue(() => db
    .selectFrom('repositories')
    .select(['id', 'disk_path', 'owner_type', 'owner_id', 'name'])
    .execute(), [])

  let examined = 0
  let packed = 0
  let indexed = 0

  for (const row of rows) {
    const owner = await ownerHandleFor(row)
    const resolved = owner ? repositoryPath(owner, String(row.name)) : { ok: false }
    if (!resolved.ok || !resolved.path) continue
    const path = resolved.path

    try {
      const counts = await measure(path)
      if (!counts)
        continue

      examined += 1

      if (dryRun) {
        packed += needsPacking(counts) ? 1 : 0
        continue
      }

      // Before the packing decision, which skips most repositories most
      // nights: the filters are wanted whether or not there is anything to
      // pack, and a freshly packed mirror is exactly the large repository
      // that needs them most.
      const filters = await runGit(path, changedPathArguments(), { timeoutMs: 15 * 60_000, priority: 'background' })
      if (filters.ok)
        indexed += 1
      else
        log.warn(`[maintenance] could not write path filters for ${row.disk_path}: ${filters.stderr}`)

      if (!needsPacking(counts))
        continue

      // Plain `gc`, keeping the default two-week prune grace. The grace period
      // is the coordination with in-flight pushes: a push between quarantine
      // merge and ref update holds objects nothing references yet, and pruning
      // "now" would delete them under it. See `packArguments` in retention.ts.
      const result = await runGit(path, packArguments(), { timeoutMs: 15 * 60_000, priority: 'background' })

      if (!result.ok) {
        log.warn(`[maintenance] could not pack ${row.disk_path}: ${result.stderr}`)
        continue
      }

      packed += 1

      // The size is why anybody looks at this number, and packing is the one
      // thing that moves it downwards.
      await recordSize(Number(row.id), path)
    }
    catch (error) {
      log.warn(`[maintenance] skipped ${row.disk_path}: ${error}`)
    }
  }

  return { examined, packed, indexed }
}

/**
 * Remove deleted repositories past the window.
 *
 * A directory whose name this does not recognise is left alone, always. The
 * bytes in here are the last copy of somebody's work, so anything unexpected is
 * a reason for a person to look rather than a reason to delete.
 */
async function sweepDeletions(retentionDays: number, dryRun: boolean, store: BlobStore): Promise<{ removed: number, kept: number }> {
  let removed = 0
  let kept = 0

  const owners = await readdir(DELETED_DIRECTORY, { withFileTypes: true }).catch(() => [])

  for (const owner of owners) {
    if (!owner.isDirectory())
      continue

    const swept = await sweepRetiredOwner(join(DELETED_DIRECTORY, owner.name), { retentionDays, dryRun, store })
    removed += swept.removed
    kept += swept.kept
  }

  return { removed, kept }
}

/**
 * One owner's retired repositories: the directory and what it kept elsewhere.
 *
 * Per owner, and exported, so the whole of what a retirement leaves behind can
 * be exercised against one owner's directory without sweeping everybody's.
 *
 * The blobs go first and the directory second, and the order is the design.
 * The marker that says which id the blobs are under lives in the directory, so
 * removing the directory first and then failing on the blobs would orphan them
 * with nothing left that names them. A blob that cannot be removed keeps the
 * directory for another night instead.
 */
export async function sweepRetiredOwner(
  ownerDirectory: string,
  options: { retentionDays: number, dryRun?: boolean, store: BlobStore, nowMs?: number },
): Promise<{ removed: number, kept: number, blobsRemoved: number }> {
  let removed = 0
  let blobsRemoved = 0

  const entries = await readdir(ownerDirectory).catch(() => [])
  const expired = expiredRetirements(entries, options.nowMs ?? Date.now(), options.retentionDays)
  let kept = entries.length - expired.length

  for (const entry of expired) {
    if (options.dryRun) {
      removed += 1
      continue
    }

    const directory = join(ownerDirectory, entry.directory)

    try {
      const marker = await readRetiredMarker(directory)

      if (marker) {
        const purged = await purgeRepositoryBlobs(options.store, marker.repositoryId)
        blobsRemoved += purged.removed

        if (purged.failed > 0) {
          kept += 1
          log.warn(`[maintenance] kept ${entry.directory} for another night: ${purged.failed} of its stored objects could not be removed`)
          continue
        }
      }

      await rm(directory, { recursive: true, force: true })
      removed += 1
      log.info(`[maintenance] removed ${basename(ownerDirectory)}/${entry.name}, deleted ${options.retentionDays}+ days ago`)
    }
    catch (error) {
      log.warn(`[maintenance] could not remove ${entry.directory}: ${error}`)
    }
  }

  return { removed, kept, blobsRemoved }
}
