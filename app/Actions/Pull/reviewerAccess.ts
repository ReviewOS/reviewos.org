import type { GitRepositoryRow } from '../Git/access'
import { db } from '@stacksjs/database'
import { canOnRepository } from '../../Permissions'
import { permissionOn } from '../Git/access'

/**
 * Whether this person can read this repository now.
 *
 * Asked of anybody about to be shown or sent a pull request: a review request
 * names its repository, title and author, so asking someone who cannot read
 * the repository tells them what is in it.
 */
export async function userMayReadRepository(userId: number, repository: GitRepositoryRow): Promise<boolean> {
  // Checked before the permission call, because a public repository is readable
  // by anyone and would otherwise say yes to a user id that does not exist.
  const reviewer = await db
    .selectFrom('users')
    .select(['id'])
    .where('id', '=', userId)
    .executeTakeFirst()

  if (!reviewer)
    return false

  const grants = await permissionOn(repository, userId)

  return canOnRepository({
    userId,
    visibility: repository.visibility,
    ownerUserId: repository.owner_type === 'user' ? repository.owner_id : null,
    ...grants,
  }, 'repository:read')
}

/** Of these repositories, the ones this person can read now. */
export async function readableRepositoryIds(userId: number, repositoryIds: Iterable<number>): Promise<Set<number>> {
  const ids = [...new Set([...repositoryIds].filter(id => Number.isInteger(id) && id > 0))]
  const readable = new Set<number>()

  if (ids.length === 0)
    return readable

  const repositories: any[] = await db.selectFrom('repositories').selectAll().where('id', 'in', ids).execute()

  for (const repository of repositories) {
    if (await userMayReadRepository(userId, repository as GitRepositoryRow))
      readable.add(Number(repository.id))
  }

  return readable
}
