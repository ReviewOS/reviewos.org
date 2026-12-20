import { canOnRepository } from '../../Permissions'
import { findRepositoryByPath, permissionOn } from '../Git/access'

/**
 * Whether somebody can still read the repository a held notification links to.
 *
 * A digest goes out hours after the event, and the recipient was checked when
 * the event happened. Removed from the organization in between, or the
 * repository made private, and the digest used to mail them the titles
 * anyway - the one channel that leaves the building, sending what the
 * interface would now refuse to show.
 *
 * Every notification link is `/{owner}/{repository}/...` (`urlFor` in
 * `Notifications/definitions.ts`), so the first two segments name the
 * repository. A link that names none, or a repository that no longer exists,
 * is not readable.
 */
export async function stillReadable(userId: number, url: string): Promise<boolean> {
  const segments = pathOf(url).split('/').filter(Boolean)

  if (segments.length < 2)
    return false

  const repository = await findRepositoryByPath(decodeURIComponent(segments[0]!), decodeURIComponent(segments[1]!))

  if (!repository)
    return false

  const grants = await permissionOn(repository, userId)

  return canOnRepository({
    userId,
    visibility: repository.visibility,
    ownerUserId: repository.owner_type === 'user' ? Number(repository.owner_id) : null,
    ...grants,
  }, 'repository:read')
}

/** The path of an absolute or relative link. */
function pathOf(url: string): string {
  try {
    return new URL(url, 'http://local.invalid').pathname
  }
  catch {
    return ''
  }
}

/**
 * One answer per recipient and repository for a whole sweep, so fifty held
 * comments on one pull request are one permission check rather than fifty.
 */
export function readableCache(): (userId: number, url: string) => Promise<boolean | null> {
  const answers = new Map<string, Promise<boolean | null>>()

  return (userId, url) => {
    const [owner = '', name = ''] = pathOf(url).split('/').filter(Boolean)
    const key = `${userId}:${owner}/${name}`

    if (!answers.has(key))
      // Null when the question could not be asked: a failed read is not a no,
      // and settling held rows as unreadable on a database blip would lose them.
      answers.set(key, stillReadable(userId, url).catch(() => null))

    return answers.get(key)!
  }
}
