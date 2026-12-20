/**
 * What a mute is of, in the words somebody would recognise.
 *
 * The notification settings listed every mute as "A pull request #4182" - the
 * row's internal id, which is not the number on the pull request, not the
 * repository it is in, and not anything a person could find again. A list of
 * switches nobody can identify is a list nobody dares switch off.
 *
 * Batched: one query per kind of subject, then one for the owners and one
 * permission pass, whatever the number of mutes. A repository the reader can
 * no longer see keeps its mute (they set it) but not its name: a mute is not a
 * way to learn what a private repository is called.
 */

import { db } from '@stacksjs/database'
import { readableRepositoryIds } from '../../app/Actions/Search/visibility'

export interface MuteSubject {
  subjectType: string
  subjectId: number
}

const WORDS: Record<string, string> = {
  repository: 'A repository',
  organization: 'An organization',
  issue: 'An issue',
  pull_request: 'A pull request',
}

/** The fallback, when the subject is gone or out of sight: the kind, without the id. */
function unnamed(type: string): string {
  const word = WORDS[type] ?? 'Something'
  return `${word} you can no longer see`
}

function idsOf(mutes: readonly MuteSubject[], type: string): number[] {
  return [...new Set(mutes
    .filter(mute => mute.subjectType === type)
    .map(mute => Number(mute.subjectId))
    .filter(id => Number.isSafeInteger(id) && id > 0))]
}

/**
 * A label for each mute, keyed `type:id`: `owner/name` for a repository, the
 * handle for an organization, and `owner/name#number` for an issue or a pull
 * request.
 */
export async function muteLabels(mutes: readonly MuteSubject[], viewerId: number | null): Promise<Map<string, string>> {
  const labels = new Map<string, string>()
  const key = (type: string, id: number) => `${type}:${id}`

  for (const mute of mutes)
    labels.set(key(mute.subjectType, mute.subjectId), unnamed(mute.subjectType))

  if (mutes.length === 0)
    return labels

  try {
    const issueIds = idsOf(mutes, 'issue')
    const pullIds = idsOf(mutes, 'pull_request')
    const organizationIds = idsOf(mutes, 'organization')

    const issues: any[] = issueIds.length > 0
      ? await db.selectFrom('issues').select(['id', 'repository_id', 'number']).where('id', 'in', issueIds).execute()
      : []
    const pulls: any[] = pullIds.length > 0
      ? await db.selectFrom('pull_requests').select(['id', 'repository_id', 'number']).where('id', 'in', pullIds).execute()
      : []

    const repositoryIds = [...new Set([
      ...idsOf(mutes, 'repository'),
      ...issues.map(row => Number(row.repository_id)),
      ...pulls.map(row => Number(row.repository_id)),
    ].filter(id => Number.isSafeInteger(id) && id > 0))]

    const repositories: any[] = repositoryIds.length > 0
      ? await db.selectFrom('repositories').select(['id', 'name', 'owner_type', 'owner_id']).where('id', 'in', repositoryIds).execute()
      : []

    const userOwners = [...new Set(repositories.filter(row => String(row.owner_type) === 'user').map(row => Number(row.owner_id)))]
    const organizationOwners = [...new Set([
      ...repositories.filter(row => String(row.owner_type) === 'organization').map(row => Number(row.owner_id)),
      ...organizationIds,
    ])]

    const users: any[] = userOwners.length > 0
      ? await db.selectFrom('users').select(['id', 'handle']).where('id', 'in', userOwners).execute()
      : []
    const organizations: any[] = organizationOwners.length > 0
      ? await db.selectFrom('organizations').select(['id', 'handle']).where('id', 'in', organizationOwners).execute()
      : []

    const userHandle = new Map(users.map(row => [Number(row.id), String(row.handle)]))
    const organizationHandle = new Map(organizations.map(row => [Number(row.id), String(row.handle)]))

    // The same read check the repository's own URL asks, for the whole list.
    const readable = viewerId !== null && repositories.length > 0
      ? await readableRepositoryIds(repositories.map(row => Number(row.id)), viewerId)
      : new Set<number>()

    const fullName = new Map<number, string>()
    for (const row of repositories) {
      if (!readable.has(Number(row.id)))
        continue

      const owner = String(row.owner_type) === 'organization'
        ? organizationHandle.get(Number(row.owner_id))
        : userHandle.get(Number(row.owner_id))

      if (owner)
        fullName.set(Number(row.id), `${owner}/${String(row.name)}`)
    }

    for (const id of idsOf(mutes, 'repository')) {
      const name = fullName.get(id)
      if (name)
        labels.set(key('repository', id), name)
    }

    for (const id of organizationIds) {
      const handle = organizationHandle.get(id)
      if (handle)
        labels.set(key('organization', id), handle)
    }

    for (const [type, rows] of [['issue', issues], ['pull_request', pulls]] as const) {
      for (const row of rows) {
        const name = fullName.get(Number(row.repository_id))
        if (name)
          labels.set(key(type, Number(row.id)), `${name}#${Number(row.number)}`)
      }
    }
  }
  catch {
    // The fallbacks are already in place. A settings page that renders with
    // plain labels beats one that renders blank because a lookup failed.
  }

  return labels
}
