import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { mkdir, rename } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { auditEvent } from '../../Audit/events'
import { auditFrom } from '../Git/audit'
import { lfsPrefix, relocateLfsObjects, retiredLfsPrefix } from '../Git/lfs'
import { assetPathsOf, removeAssetBlobs } from '../Release/assets'
import { repositoryPath } from '../Git/storage'
import { authorizeRepository } from './authorize'
import { recountForks } from './counters'
import { markRetired } from './retiredData'
import { sweepPolymorphic } from './polymorphic'
import { retiredPath } from './settings'
import { refuse, succeed } from '../Support/forge'

/**
 * Delete a repository.
 *
 * Nothing is unlinked. The bare repository is moved to
 * `storage/repos-deleted/{owner}/{name}.{timestamp}.git` and the row is removed,
 * so an accidental delete is a `mv` away from being undone for as long as the
 * retention sweep leaves it there. The difference between "deleted the wrong
 * repository" and "deleted the wrong repository and it is gone" is not a
 * difference this product should be able to produce.
 *
 * The name has to be typed back, exactly. It is the only confirmation that
 * survives a misdirected click, a stale tab, or a script pointed at the wrong
 * repository - all three of which produce a correctly authorized request for
 * the wrong thing, which is what the permission check cannot catch.
 */
export default new Action({
  name: 'DeleteRepository',
  description: 'Delete a repository, keeping it recoverable',
  method: 'DELETE',

  /*
   * Declared here so the generated reference lists them and the validator
   * enforces them from the same object. `owner` plus one of `repo` or
   * `repository` is how every repository-scoped endpoint is addressed - see
   * `authorizeRepository` - and a caller that forgets one should be told that
   * rather than shown a 404 that reads as "no such repository".
   */
  validations: {
    owner: { rule: schema.string().required() },
    repo: { rule: schema.string() },
    repository: { rule: schema.string() },
    confirm: { rule: schema.string() },
  },

  responses: {
    200: { description: 'Deleted: the row and the repository on disk, together.' },
    401: { description: 'Unauthenticated.' },
    403: { description: 'Not yours to delete.' },
    422: { description: 'The confirmation did not match the repository name. Deleting a repository takes the name, typed.' },
    404: { description: 'No such repository, or none this caller may see. A private repository answers this rather than 403, because a 403 confirms it exists.' },
  },

  async handle(request: RequestInstance) {
    const auth = await authorizeRepository(request, 'repository:delete')
    if (!auth.ok)
      return refuse(request, auth.error, auth.status)

    const { repository, user } = auth.context
    const owner = String(request.get('owner') ?? '').trim().toLowerCase()
    const confirmation = String(request.get('confirm') ?? '').trim()

    if (confirmation !== repository.name && confirmation !== `${owner}/${repository.name}`)
      return refuse(request, `Type ${owner}/${repository.name} to confirm`, 422)

    const from = repositoryPath(owner, repository.name)
    const retiredAt = Date.now()
    const retired = retiredPath(owner, repository.name, retiredAt)

    if (!from.ok || !retired)
      return refuse(request, 'That repository cannot be deleted by name', 422)

    // The rows no foreign key can reach, removed first because finding them
    // needs the issues and pull requests the cascade is about to take. A
    // failure here is a delete that did not happen: nothing has moved on disk
    // and the row is intact.
    const swept = await sweepPolymorphic(Number(repository.id))
    if (!swept.ok)
      return refuse(request, swept.error, 500)

    // Recorded before the row goes, because afterwards there is no id to look
    // up and no name to report. The audit row and the directory on disk are
    // between them the whole record of what happened.
    await auditEvent('repository:deleted', {
      subject: { type: 'repository', id: Number(repository.id) },
      actorId: user?.id ?? null,
      ...await auditFrom(request),
      repositoryId: Number(repository.id),
      organizationId: repository.owner_type === 'organization' ? Number(repository.owner_id) : null,
      detail: { owner, name: repository.name, retired_to: retired, swept: swept.removed },
    })

    const parentId = Number(repository.parent_id ?? 0)

    // Where the release assets are stored, read while the rows that say so
    // still exist. The cascade below takes the rows; the files are removed
    // once it has, because nothing could find them again afterwards - the
    // retired bare repository can be moved back, its releases cannot.
    const assets = await assetPathsOf({ repositoryId: Number(repository.id) }).catch(() => [] as string[])

    // Database first, disk second, and the order is the whole design. A failure
    // here is a delete that did not happen: the row is intact, the directory
    // has not moved, and the repository still works. The other order moves the
    // repository aside and *then* discovers it cannot remove the row, which
    // leaves a repository that is gone from disk and still listed.
    //
    // One statement. Everything that hangs off a repository goes with it
    // because the foreign keys say so, and the forks detach because
    // `repositories.parent_id` says so. This used to be three hundred lines
    // that read the foreign keys out of `information_schema`, sorted the tables
    // so nothing was deleted before the rows pointing at it, and emptied them
    // one by one - a second implementation of a rule the database already
    // holds, and the kind that goes wrong quietly when somebody adds a table
    // and only one of the two learns about it.
    try {
      await db.deleteFrom('repositories').where('id', '=', Number(repository.id)).execute()
    }
    catch (error) {
      return refuse(request, `That repository could not be deleted: ${error}`, 500)
    }

    await removeAssetBlobs(assets).catch(() => 0)

    // Deleting a fork is one fewer fork. Recomputed rather than decremented,
    // for the reason every counter here is: an increment nobody can verify is
    // an increment that has been wrong since the day it was written.
    if (parentId > 0)
      await recountForks(parentId)

    const to = resolve(retired)
    let onDisk = true

    try {
      await mkdir(dirname(to), { recursive: true })
      await rename(from.path!, to)
    }
    catch (error: any) {
      // The row is already gone, so this cannot be undone by refusing. A
      // repository whose directory could not be moved is still recoverable -
      // the bare repository is sitting where it always was, under
      // `storage/repos` - so say where it is rather than reporting a failure
      // for a delete that did happen.
      if (error?.code !== 'ENOENT') {
        return succeed(request, {
          deleted: `${owner}/${repository.name}`,
          recoverable_at: from.relative,
          warning: `The repository was deleted, but its files could not be moved aside: ${error}`,
        }, 'Repository deleted')
      }
      onDisk = false
    }

    // Which id this was, written where the retention sweep will find it. Its
    // caches and its write-ahead log are keyed by that id in the blob store,
    // and once the row is gone nothing else can say which keys were its. Not
    // fatal: a retired directory without it is swept as before, and only its
    // blobs are left behind.
    await markRetired(to, {
      repositoryId: Number(repository.id),
      owner,
      name: repository.name,
      deletedAt: new Date(retiredAt).toISOString(),
      onDisk,
    }).catch(() => undefined)

    // The large files are moved aside with it, beside nothing that serves
    // them. Left under `lfs/{owner}/{name}` they were never deleted at all, and
    // the next repository created with this name answered LFS downloads with
    // the deleted one's objects. Moved rather than removed, for the reason the
    // bare repository is: a delete here is meant to be recoverable.
    await relocateLfsObjects(lfsPrefix(owner, repository.name), retiredLfsPrefix(owner, repository.name, retiredAt)).catch(() => undefined)

    return succeed(request, {
      deleted: `${owner}/${repository.name}`,
      recoverable_at: retired,
    }, 'Repository deleted')
  },
})
