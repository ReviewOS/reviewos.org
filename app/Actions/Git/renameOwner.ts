import { db } from '@stacksjs/database'
import { moveRepository } from './move'

/**
 * Change an owner's handle, moving its repositories on disk with it.
 *
 * A repository's place on disk is `{owner handle}/{name}.git`, and every read
 * resolves it from the handle. Changing the handle used to be one UPDATE, so
 * the next page load looked under the new handle, found nothing, and every
 * repository the owner had - code, pull requests' diffs, clones, pushes - was
 * unreachable until somebody moved the directories by hand.
 *
 * Disk first, then the rows, like a transfer: a directory that moved and a row
 * that did not is undone by moving it back, which a row that changed and a
 * directory that would not move cannot be. Every repository moves or none
 * does, so a failure halfway leaves the owner exactly as it was.
 */
export async function renameOwner(kind: 'user' | 'organization', ownerId: number, from: string, to: string): Promise<{ ok: true } | { ok: false, error: string }> {
  const repositories: any[] = await db
    .selectFrom('repositories')
    .select(['id', 'name'])
    .where('owner_type', '=', kind)
    .where('owner_id', '=', ownerId)
    .execute()

  const moved: Array<{ id: number, name: string, diskPath: string }> = []

  const undo = async () => {
    for (const repository of moved.reverse())
      await moveRepository(to, from, repository.name).catch(() => undefined)
  }

  for (const repository of repositories) {
    try {
      moved.push({ id: Number(repository.id), name: String(repository.name), diskPath: await moveRepository(from, to, String(repository.name)) })
    }
    catch (error: any) {
      // A repository with no directory yet - created and never pushed to, or
      // already missing - has nothing to move, and must not stop the others.
      if (error?.code === 'ENOENT')
        continue

      await undo()
      return { ok: false, error: `${from}/${repository.name} could not be moved, so the handle was not changed` }
    }
  }

  try {
    await db.transaction(async (tx: any) => {
      await tx.updateTable(kind === 'user' ? 'users' : 'organizations').set({ handle: to }).where('id', '=', ownerId).execute()

      for (const repository of moved)
        await tx.updateTable('repositories').set({ disk_path: repository.diskPath }).where('id', '=', repository.id).execute()
    })
  }
  catch (error) {
    await undo()
    throw error
  }

  return { ok: true }
}
