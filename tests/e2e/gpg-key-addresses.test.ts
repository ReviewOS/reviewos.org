// A GPG key's addresses count only when its account has verified them.
//
// A key's user IDs are text its holder typed, so a key claiming `ceo@corp.com`
// proves nothing about corp.com. Signatures are matched to a commit's author by
// address, and taking the key at its word let anybody show "Verified" on
// commits written in somebody else's name.
//
// No gpg here: what is under test is which addresses `registeredKeys` hands the
// verifier, which is the whole of the decision. `commit-signature-page.test.ts`
// drives a real signature through it when REVIEWOS_GPG_TESTS=1.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rescue } from '@stacksjs/error-handling'

const created = { userId: 0, keyId: 0, handle: '', email: '', secondary: '', fingerprint: '' }

let available = false
let db: any = null

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

async function addressesOfTheKey(): Promise<string[]> {
  const { registeredKeys } = await import('../../app/Actions/Git/signatures')
  const key = (await registeredKeys()).find(row => String(row.key_id) === created.fingerprint)

  return (key?.emails as string[] | undefined) ?? []
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')

    await injectGlobalAutoImports()
    db = (globalThis as any).db
    await db.selectFrom('users').select(['id']).limit(1).execute()

    created.handle = unique('gpgaddr')
    created.email = `${created.handle}@example.com`
    created.secondary = `${created.handle}@work.example.com`
    created.fingerprint = Buffer.from(crypto.getRandomValues(new Uint8Array(20))).toString('hex').toUpperCase()

    const user: any = await db.insertInto('users')
      .values({ name: 'Key holder', email: created.email, handle: created.handle, password: 'x' })
      .returning(['id']).executeTakeFirst()

    created.userId = Number(user?.id)

    // The key claims the account's own address, a secondary one, and a
    // stranger's. Only what the account has verified may survive.
    const key: any = await db.insertInto('gpg_keys').values({
      user_id: created.userId,
      key_id: created.fingerprint,
      public_key: '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\n-----END PGP PUBLIC KEY BLOCK-----',
      emails: JSON.stringify([created.email, created.secondary, 'ceo@corp.example']),
      expires_at: null,
    }).returning(['id']).executeTakeFirst()

    created.keyId = Number(key?.id)
    available = true
  }
  catch (error) {
    console.warn(`[gpg-key-addresses] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 120_000)

afterAll(async () => {
  try {
    if (created.keyId)
      await rescue(() => db.deleteFrom('gpg_keys').where('id', '=', created.keyId).execute(), undefined)

    if (created.userId) {
      await rescue(() => db.deleteFrom('user_emails').where('user_id', '=', created.userId).execute(), undefined)
      await rescue(() => db.deleteFrom('users').where('id', '=', created.userId).execute(), undefined)
    }
  }
  catch { /* the next run uses fresh names */ }
})

describe('a registered key', () => {
  test('verifies nothing while its account has verified no address', async () => {
    if (!available)
      return

    expect(await addressesOfTheKey()).toEqual([])
  })

  test('keeps the primary address once it is verified, and never the stranger’s', async () => {
    if (!available)
      return

    await db.updateTable('users').set({ email_verified_at: new Date().toISOString() }).where('id', '=', created.userId).execute()

    expect(await addressesOfTheKey()).toEqual([created.email])
  })

  test('and a secondary address once that one is verified too', async () => {
    if (!available)
      return

    await db.insertInto('user_emails').values({
      user_id: created.userId,
      email: created.secondary,
      verified_at: new Date().toISOString(),
    }).execute()

    expect(await addressesOfTheKey()).toEqual([created.email, created.secondary])
  })
})
