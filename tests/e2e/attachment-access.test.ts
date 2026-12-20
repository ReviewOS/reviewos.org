// Attachments, reached by the credentials scripts actually carry.
//
// Uploading has always taken a `ros_` token, because `authorizeRepository`
// resolves one. Reading did not: the serving route has no auth middleware and
// asked `currentUser`, which refuses a fine-grained token on purpose - so a CLI
// that uploaded a screenshot to a private repository was told the file it had
// just stored did not exist.
//
// And the store itself is bounded per account. Uploading needs only read
// access, so without an allowance any account could fill the disk through any
// public repository.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { ATTACHMENT_BYTES_PER_HOUR, attachmentBlobKey } from '../../app/Actions/Attachment/storage'

const created = { userId: 0, handle: '', name: '', repositoryId: 0, token: '', narrow: '', keys: [] as string[] }

let available = false
let db: any = null
let server: any = null
let port = 0

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

/** A PNG as far as the sniffing is concerned: the signature, then padding. */
function png(): Blob {
  const bytes = new Uint8Array(256)
  bytes.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])

  return new Blob([bytes], { type: 'image/png' })
}

async function upload(token: string): Promise<{ status: number, body: any }> {
  const form = new FormData()
  form.set('owner', created.handle)
  form.set('repo', created.name)
  form.set('file', png(), 'screenshot.png')

  const answer = await fetch(`http://127.0.0.1:${port}/api/repos/attachments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    body: form,
  })
  const body: any = await answer.json().catch(() => null)

  if (body?.key)
    created.keys.push(String(body.key))

  return { status: answer.status, body }
}

async function read(key: string, token?: string): Promise<number> {
  const answer = await fetch(`http://127.0.0.1:${port}/attachments/${key}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
  await answer.arrayBuffer().catch(() => null)

  return answer.status
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    const { route } = await import('@stacksjs/router')

    await injectGlobalAutoImports()
    db = (globalThis as any).db
    await db.selectFrom('users').select(['id']).limit(1).execute()

    await route.importRoutes()
    server = await route.serve({ port: 0, hostname: '127.0.0.1' })
    port = Number((server as any)?.port ?? 0)

    created.handle = unique('att')
    const owner: any = await db
      .insertInto('users')
      .values({ name: 'Attachment Owner', email: `${created.handle}@example.com`, handle: created.handle, password: 'x' })
      .returning(['id'])
      .executeTakeFirst()
    created.userId = Number(owner?.id)

    created.name = unique('private')
    const repository: any = await db
      .insertInto('repositories')
      .values({
        owner_type: 'user',
        owner_id: created.userId,
        name: created.name,
        visibility: 'private',
        default_branch: 'main',
        disk_path: `${created.handle}/${created.name}.git`,
      })
      .returning(['id'])
      .executeTakeFirst()
    created.repositoryId = Number(repository?.id)

    const { generateToken } = await import('../../app/Actions/Tokens/secret')

    const issue = async (selection: string, grants: Array<[string, string]>): Promise<{ token: string, id: number }> => {
      const secret = generateToken()
      const row: any = await db.insertInto('access_tokens').values({
        user_id: created.userId,
        name: 'attachment test',
        prefix: secret.prefix,
        token_hash: secret.hash,
        selection,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      }).returning(['id']).executeTakeFirst()

      for (const [scope, level] of grants)
        await db.insertInto('access_token_permissions').values({ access_token_id: Number(row?.id), scope, level }).execute()

      return { token: secret.token, id: Number(row?.id) }
    }

    created.token = (await issue('all', [['contents', 'read'], ['issues', 'write']])).token
    // Same person, but a token selected for no repository at all: it must not
    // read this one's files just because its owner may.
    created.narrow = (await issue('selected', [['contents', 'read']])).token

    available = true
  }
  catch (error) {
    console.warn(`[attachment-access] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 120_000)

afterAll(async () => {
  try {
    server?.stop?.()

    const { blobStore } = await import('../../app/Actions/Git/blobs')
    const store = await blobStore()
    for (const key of created.keys)
      await store.delete(attachmentBlobKey(key)!).catch(() => {})

    if (created.userId) {
      await db.deleteFrom('attachments').where('uploader_id', '=', created.userId).execute()
      const tokens: any[] = await db.selectFrom('access_tokens').select(['id']).where('user_id', '=', created.userId).execute()
      if (tokens.length > 0)
        await db.deleteFrom('access_token_permissions').where('access_token_id', 'in', tokens.map(one => Number(one.id))).execute()
      await db.deleteFrom('access_tokens').where('user_id', '=', created.userId).execute()
    }
    if (created.repositoryId)
      await db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute()
    if (created.userId)
      await db.deleteFrom('users').where('id', '=', created.userId).execute()
  }
  catch { /* the next run uses fresh names */ }
}, 30_000)

describe('reading a private attachment', () => {
  test('works with the token that uploaded it', async () => {
    if (!available)
      return

    const uploaded = await upload(created.token)
    expect(uploaded.status).toBe(201)

    expect(await read(String(uploaded.body.key), created.token)).toBe(200)
  }, 60_000)

  test('is missing to a stranger', async () => {
    if (!available)
      return

    expect(await read(created.keys[0]!)).toBe(404)
  }, 60_000)

  test('and to a token of the same person that does not reach the repository', async () => {
    if (!available)
      return

    expect(await read(created.keys[0]!, created.narrow)).toBe(404)
  }, 60_000)

  test('and a token that is ours but not valid is told so', async () => {
    if (!available)
      return

    expect(await read(created.keys[0]!, 'ros_notarealtokenatall')).toBe(401)
  }, 60_000)
})

describe('how much one account may store', () => {
  test('stops at the hourly allowance', async () => {
    if (!available)
      return

    // A row claiming the whole hour's allowance, as if it had just been
    // uploaded. No bytes behind it: the allowance counts the record.
    const filler = unique('').padEnd(32, '0').slice(0, 32).replace(/[^0-9a-f]/g, '0')
    await db.insertInto('attachments').values({
      key: filler,
      repository_id: created.repositoryId,
      uploader_id: created.userId,
      filename: 'filler.bin',
      content_type: 'application/zip',
      byte_size: ATTACHMENT_BYTES_PER_HOUR,
    }).execute()

    const refused = await upload(created.token)

    expect(refused.status).toBe(429)
  }, 60_000)
})
