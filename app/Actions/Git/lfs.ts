/**
 * Large files, and where this forge keeps them.
 *
 * The protocol is `ts-git-lfs`: pointer files, the batch API's decisions, the
 * content-addressed store, and the HTTP surface. What lives here is the three
 * things that are this forge's own and cannot be a library's:
 *
 * - **Where the objects go.** One store per repository, beside the bare
 *   repository rather than inside it, because `storage/repos/{owner}/{name}.git`
 *   is git's and nothing else should write there.
 * - **Who may read and write.** The same rule the wire protocol uses, from the
 *   same function. A second opinion about permissions is a security bug waiting
 *   for the two to disagree, and LFS is a way of reading a repository's
 *   contents like any other.
 * - **Where locks live.** In the database, so they survive a restart. A lock
 *   that a deploy forgets is a lock somebody was relying on.
 */

import type { Actor, LockRecord, LockStore, ObjectStoreLike } from 'ts-git-lfs'
import type { MalwarePolicy, MalwareScanner } from '../Security/malware'
import { ObjectStore, verifyObject } from 'ts-git-lfs'
import { normalizeMalwarePolicy, scanMalwareBytes } from '../Security/malware'
import { blobStore } from './blobs'
import { join, resolve } from 'node:path'
import { path as frameworkPath } from '@stacksjs/path'

export interface LfsObjectStoreOptions {
  policy?: MalwarePolicy
  scanner?: MalwareScanner
  repositoryId?: number | null
  onWarning?: (detail: { oid: string, signature: string, reason: string }) => void
}

/**
 * The LFS object store, on this forge's blob store.
 *
 * ts-git-lfs ships an `ObjectStore` rooted at a directory, and that is what
 * this used. It could not survive the object store moving off local disk: the
 * library's download route opened `pathFor(oid)` itself, so a bucket-backed
 * store satisfied every other route and 404'd on the bytes. Fixed upstream in
 * ts-git-lfs 0.1.3, which types the option as `ObjectStoreLike` and asks the
 * store to stream - so this adapter is possible at all.
 *
 * The keys keep the layout the library used, one directory per repository with
 * a two-level fan-out, so an instance that already has LFS objects on disk
 * finds every one of them exactly where it left them.
 */
export function blobObjectStore(owner: string, name: string, options: LfsObjectStoreOptions = {}): ObjectStoreLike {
  const prefix = lfsPrefix(owner, name)
  const keyFor = (oid: string): string => `${prefix}/${oid.slice(0, 2)}/${oid.slice(2, 4)}/${oid}`
  const policy = normalizeMalwarePolicy(options.policy)

  return {
    async lookup(oid: string) {
      const found = await (await blobStore()).stat(keyFor(oid))

      return found ? { oid: oid as any, size: found.size } : null
    },

    async has(oid: string) {
      return Boolean(await (await blobStore()).stat(keyFor(oid)))
    },

    async read(oid: string) {
      const stream = await (await blobStore()).get(keyFor(oid))

      return stream ? new Uint8Array(await new Response(stream).arrayBuffer()) : null
    },

    /*
     * Synchronous by the library's signature, and the store's `get` is not -
     * so each pull waits for the source reader without reading ahead. The
     * whole point of an object being in LFS is that it is too big to want a
     * copy of in memory, so this must not become a `read`.
     */
    stream(oid: string) {
      const key = keyFor(oid)

      const opened = blobStore().then(store => store.get(key)).then(source => source?.getReader() ?? null)
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          const reader = await opened
          if (!reader) { controller.close(); return }
          const next = await reader.read()
          if (next.done) { reader.releaseLock(); controller.close() }
          else controller.enqueue(next.value)
        },
        async cancel(reason) { await (await opened)?.cancel(reason) },
      })
    },

    async write(bytes: Uint8Array, expected: { oid: string, size?: number }) {
      /*
       * The hash is checked here, by the library's own `verifyObject`, and
       * that is not optional politeness: an LFS object is addressed by the
       * hash of its content, and a store that writes whatever it is handed
       * under whatever name it is given lets one upload replace another
       * object's bytes. The library's own store verifies before writing; an
       * adapter that skips it silently removes the check for the whole
       * feature.
       *
       * The first version of this adapter did exactly that, and the existing
       * "bytes that do not hash to the id in the URL are refused" test caught
       * it - a 200 where a 422 belonged.
       */
      const verified = await verifyObject(bytes, expected)

      if (!verified.ok)
        return { ok: false, reason: verified.reason }

      // Scan verified bytes before storing so infected LFS objects never land
      // in object storage.
      const verdict = await scanMalwareBytes(
        bytes,
        { surface: 'lfs', oid: verified.oid, repositoryId: options.repositoryId ?? null },
        options.scanner,
      )
      if (!verdict.clean) {
        if (policy === 'warn') {
          options.onWarning?.({ oid: verified.oid, signature: verdict.signature, reason: verdict.reason })
        }
        else {
          return { ok: false, reason: `LFS object ${verified.oid} refused: ${verdict.reason}` }
        }
      }

      const key = keyFor(verified.oid)
      const store = await blobStore()

      // Content-addressed, so an object already there is the same bytes.
      const already = await store.stat(key)

      if (already)
        return { ok: true, oid: verified.oid, size: verified.size }

      const written = await store.put(key, bytes)

      return { ok: true, oid: verified.oid, size: written.size }
    },

    async remove(oid: string) {
      await (await blobStore()).delete(keyFor(oid))

      return true
    },
  }
}

/**
 * The object store for one repository.
 *
 * Beside the bare repository, not inside it. git owns everything under
 * `.git`, and an LFS object appearing in `git count-objects` would make the
 * repository size accounting wrong in a way nobody would think to look for.
 */
export function storeFor(owner: string, name: string): ObjectStore {
  const root = resolve(frameworkPath.storagePath('lfs'), owner.toLowerCase(), stripGitSuffix(name).toLowerCase())

  return new ObjectStore(root)
}

/** The path an object would have, for anything that needs to look. */
export function storeRoot(owner: string, name: string): string {
  return resolve(frameworkPath.storagePath('lfs'), owner.toLowerCase(), stripGitSuffix(name).toLowerCase())
}

/**
 * The blob-store prefix one repository's LFS objects live under.
 *
 * Keyed by owner and name, which is why anything that changes either has to
 * move the objects with the repository: see `relocateLfsObjects`.
 */
export function lfsPrefix(owner: string, name: string): string {
  return `lfs/${owner.toLowerCase()}/${stripGitSuffix(name).toLowerCase()}`
}

/** Where a deleted repository's LFS objects are kept, beside its retired bare repository. */
export function retiredLfsPrefix(owner: string, name: string, now: number): string {
  return `lfs-deleted/${owner.toLowerCase()}/${stripGitSuffix(name).toLowerCase()}.${now}`
}

/**
 * Move every LFS object under one prefix to another.
 *
 * The objects are keyed by the repository's owner and name, and nothing that
 * changed either touched them. A rename or a transfer moved the bare
 * repository and left its large files behind, so every pointer in it resolved
 * to a missing object; a delete left them in place, so the next repository
 * created with that name inherited them - a stranger's files, served as its
 * own. Keying by repository id would end both, and would also mean migrating
 * every existing object's key; moving them is the change that needs no
 * migration.
 *
 * Content-addressed, so an object already at the destination is the same
 * bytes and the source copy is simply dropped. A driver that can rename
 * (`move`) does; anything else copies and then deletes, so no object is ever
 * in neither place. Returns how many could not be moved, for the caller to
 * report; one failed object does not stop the rest.
 */
export async function relocateLfsObjects(fromPrefix: string, toPrefix: string): Promise<{ moved: number, failed: number }> {
  if (fromPrefix === toPrefix)
    return { moved: 0, failed: 0 }

  const store = await blobStore()
  const listed = await store.list(fromPrefix)
  let moved = 0
  let failed = 0

  for (const { key } of listed) {
    if (!key.startsWith(`${fromPrefix}/`))
      continue

    const target = `${toPrefix}${key.slice(fromPrefix.length)}`

    try {
      if (await store.stat(target)) {
        await store.delete(key)
      }
      else if (store.move) {
        await store.move(key, target)
      }
      else {
        const body = await store.get(key)
        if (!body)
          continue
        await store.put(target, body)
        await store.delete(key)
      }

      moved += 1
    }
    catch {
      failed += 1
    }
  }

  return { moved, failed }
}

/** `repo.git` and `repo` name the same repository over the wire. */
export function stripGitSuffix(name: string): string {
  return name.endsWith('.git') ? name.slice(0, -'.git'.length) : name
}

/**
 * The endpoint clients are told to use.
 *
 * Absolute, because it goes into every action href in a batch response and the
 * client has to be able to reach it - the path this process sees is not
 * necessarily the URL anybody else does.
 */
export function endpointFor(request: Request, owner: string, name: string): string {
  const url = new URL(request.url)
  const base = `${url.protocol}//${url.host}`

  return `${base}/${owner}/${stripGitSuffix(name)}.git/info/lfs`
}

/**
 * Locks, in the database.
 *
 * The `LockStore` interface is four methods, and this is the whole
 * implementation of it against `repository_lfs_locks`. Scoped by repository:
 * two repositories may each hold a lock on `src/art.psd`, and they are not the
 * same lock.
 */
export class DatabaseLockStore implements LockStore {
  constructor(private readonly repositoryId: number) {}

  async find(path: string): Promise<LockRecord | null> {
    const row = await db
      .selectFrom('repository_lfs_locks')
      .selectAll()
      .where('repository_id', '=', this.repositoryId)
      .where('path', '=', path)
      .executeTakeFirst()

    return row ? toRecord(row) : null
  }

  async byId(id: string): Promise<LockRecord | null> {
    const row = await db
      .selectFrom('repository_lfs_locks')
      .selectAll()
      .where('repository_id', '=', this.repositoryId)
      .where('lock_id', '=', id)
      .executeTakeFirst()

    return row ? toRecord(row) : null
  }

  async list(filter: { path?: string, id?: string, refspec?: string }): Promise<LockRecord[]> {
    let query = db
      .selectFrom('repository_lfs_locks')
      .selectAll()
      .where('repository_id', '=', this.repositoryId)

    // One column per call rather than a composed predicate: the query builder
    // renders a chain of single-column `where`s correctly and has been wrong
    // about anything cleverer.
    if (filter.path)
      query = query.where('path', '=', filter.path)
    if (filter.id)
      query = query.where('lock_id', '=', filter.id)
    if (filter.refspec)
      query = query.where('ref', '=', filter.refspec)

    const rows: any[] = await query.execute()

    return rows.map(toRecord)
  }

  async create(lock: LockRecord): Promise<void> {
    await db.insertInto('repository_lfs_locks').values({
      repository_id: this.repositoryId,
      lock_id: lock.id,
      path: lock.path,
      owner_id: Number(lock.ownerId),
      owner_name: lock.owner.name,
      ref: lock.ref ?? null,
      locked_at: lock.locked_at,
    }).execute()
  }

  async remove(id: string): Promise<void> {
    await db
      .deleteFrom('repository_lfs_locks')
      .where('repository_id', '=', this.repositoryId)
      .where('lock_id', '=', id)
      .execute()
  }
}

function toRecord(row: any): LockRecord {
  return {
    id: String(row.lock_id),
    path: String(row.path),
    locked_at: String(row.locked_at),
    owner: { name: String(row.owner_name) },
    ownerId: Number(row.owner_id),
    ref: row.ref ? String(row.ref) : undefined,
  }
}

/** The actor a lock is taken by, from whoever the request authenticated as. */
export function actorFrom(user: { id: unknown, name?: unknown, handle?: unknown } | null | undefined, mayForce = false): Actor | undefined {
  if (!user || user.id === undefined || user.id === null)
    return undefined

  const name = String(user.handle ?? user.name ?? '').trim()

  return { id: Number(user.id), name: name || `user ${user.id}`, mayForce }
}

/** Where an object lives on disk, for the maintenance sweep and size accounting. */
export function objectPathIn(owner: string, name: string, oid: string): string {
  return join(storeRoot(owner, name), oid.slice(0, 2), oid.slice(2, 4), oid)
}
