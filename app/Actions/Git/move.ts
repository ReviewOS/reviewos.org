import { lstat, mkdir, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { lfsPrefix, relocateLfsObjects } from './lfs'
import { repositoryPath } from './storage'

/** Move the existing bare repository without replacing anything at the destination. */
export async function moveRepository(fromOwner: string, toOwner: string, name: string): Promise<string> {
  const from = repositoryPath(fromOwner, name)
  const to = repositoryPath(toOwner, name)
  if (!from.ok || !to.ok)
    throw new Error('That owner or repository name cannot be used')

  const destination = await lstat(to.path!).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (destination)
    throw new Error(`${toOwner}/${name} already exists on disk`)

  await mkdir(dirname(to.path!), { recursive: true })
  await rename(from.path!, to.path!)

  // The large files go with it. They are keyed by owner and name, so a
  // transfer that moved only the bare repository left every LFS pointer in it
  // resolving to nothing under the new owner, and the old owner's next
  // repository by that name inherited them. A rollback calls this in the other
  // direction and brings them back the same way. Best-effort: an object that
  // will not move is still where it was, which is no worse than before.
  await relocateLfsObjects(lfsPrefix(fromOwner, name), lfsPrefix(toOwner, name)).catch(() => undefined)

  return to.relative!
}
