// Account security gaps an audit found, each pinned by the behaviour that was
// wrong rather than by the code that fixed it.
//
// Grouped in one file because they share their fixtures - a person with a
// second factor, a narrow access token, an organization that requires a
// factor - and because each is a place where a credential reached further than
// the account said it should:
//
// - a provider identity linked to a local account on an address that account
//   never proved, and a closed instance taking social sign-ups;
// - social sign-in skipping the account's second factor;
// - disabling two-factor, and adding or removing a passkey, past the lockout or
//   with no factor at all;
// - a password reset leaving this instance's own access tokens working;
// - narrow tokens reading the inbox, the feed, the token list and the whole
//   review queue;
// - token rotation dropping the hourly caps, and pending invitations counted as
//   membership;
// - an organization's two-factor requirement ignored by everything except
//   repository access;
// - a sign-in page with nowhere to type the code it asked for.

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { Buffer } from 'node:buffer'

const created = {
  userIds: [] as number[],
  organizationIds: [] as number[],
  repositoryIds: [] as number[],
  pullRequestIds: [] as number[],
  tokenIds: [] as number[],
  emails: [] as string[],
}

let available = false
let port = 0
let server: any = null

/** Whether the next new social account finds registration closed. */
let registrationClosed = false

/** What the stub provider answers with on the next callback. */
let nextProfile: Record<string, unknown> = {}

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

function db(): any {
  return (globalThis as any).db
}

async function makeUser(prefix: string, values: Record<string, unknown> = {}): Promise<{ id: number, handle: string, email: string }> {
  const handle = unique(prefix)
  const email = String(values.email ?? `${handle}@example.com`)
  const row: any = await db()
    .insertInto('users')
    .values({ name: 'Security Gap', email, handle, password: 'x', ...values })
    .returning(['id'])
    .executeTakeFirst()

  created.userIds.push(Number(row.id))
  created.emails.push(email)

  return { id: Number(row.id), handle, email }
}

/** Somebody with TOTP turned on, and the secret their app would hold. */
async function userWithTotp(prefix: string): Promise<{ id: number, handle: string, email: string, secret: string }> {
  const { generateTwoFactorSecret } = await import('@stacksjs/auth')
  const secret = generateTwoFactorSecret()
  const user = await makeUser(prefix, { two_factor_secret: secret, two_factor_enabled: true })

  return { ...user, secret }
}

async function currentCode(secret: string): Promise<string> {
  const { generateTwoFactorToken } = await import('@stacksjs/auth')

  return await generateTwoFactorToken(secret)
}

/**
 * A request as an action reads it, signed in as `userId` through a session.
 *
 * `__fineGrainedToken: null` is the auth middleware's "looked, and there was
 * no access token" - so these are the person acting as themselves.
 */
function sessionRequest(userId: number, body: Record<string, unknown>, options: { accept?: string, cookie?: string, url?: string } = {}): any {
  const headers = new Headers({ accept: options.accept ?? 'application/json' })
  if (options.cookie)
    headers.set('cookie', options.cookie)

  return {
    __fineGrainedToken: null,
    get: (field: string) => body[field],
    user: async () => (userId ? { id: userId } : null),
    headers,
    header: (name: string) => headers.get(name),
    url: options.url ?? 'http://reviewos.test/api',
  }
}

async function json(answer: any): Promise<{ status: number, body: any, headers: Headers }> {
  const status = Number(answer?.status ?? 0)
  const headers: Headers = answer?.headers instanceof Headers ? answer.headers : new Headers()
  const body = typeof answer?.json === 'function' ? await answer.json().catch(() => null) : (answer?.body ?? answer)

  return { status, body, headers }
}

async function issueToken(userId: number, selection: string, grants: [string, string][], repositoryIds: number[] = [], extra: Record<string, unknown> = {}): Promise<{ id: number, token: string }> {
  const { generateToken } = await import('../../app/Actions/Tokens/secret')
  const issued = generateToken()
  const row: any = await db()
    .insertInto('access_tokens')
    .values({
      user_id: userId,
      name: unique('gap token '),
      prefix: issued.prefix,
      token_hash: issued.hash,
      selection,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      ...extra,
    })
    .returning(['id'])
    .executeTakeFirst()

  const id = Number(row.id)
  created.tokenIds.push(id)

  for (const [scope, level] of grants)
    await db().insertInto('access_token_permissions').values({ access_token_id: id, scope, level }).execute()

  for (const repositoryId of repositoryIds)
    await db().insertInto('access_token_repositories').values({ access_token_id: id, repository_id: repositoryId }).execute()

  return { id, token: issued.token }
}

async function makeRepository(ownerType: 'user' | 'organization', ownerId: number, visibility = 'private'): Promise<number> {
  const name = unique('gaprepo')
  const row: any = await db()
    .insertInto('repositories')
    .values({ owner_type: ownerType, owner_id: ownerId, name, visibility, default_branch: 'main', disk_path: `gap/${name}.git` })
    .returning(['id'])
    .executeTakeFirst()

  created.repositoryIds.push(Number(row.id))

  return Number(row.id)
}

async function makeOrganization(requireTwoFactor = false): Promise<number> {
  const handle = unique('gaporg')
  const row: any = await db()
    .insertInto('organizations')
    .values({ name: handle, handle, require_two_factor: requireTwoFactor })
    .returning(['id'])
    .executeTakeFirst()

  created.organizationIds.push(Number(row.id))

  return Number(row.id)
}

async function call(method: string, path: string, token: string, body?: Record<string, unknown>): Promise<{ status: number, body: any }> {
  const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json', 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })

  return { status: answer.status, body: await answer.json().catch(() => null) }
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    await injectGlobalAutoImports()
    await db().selectFrom('users').select(['id']).limit(1).execute()

    /*
     * Two seams, both replaced in this process only.
     *
     * The instance setting, because writing `registration = closed` to the
     * shared settings table would close registration for every other suite
     * running against this database. And the provider, because the thing under
     * test is what happens *after* a provider has answered - a real one needs
     * a browser and an account at GitHub.
     */
    const settings = { ...(await import('../../app/Ops/settings')) }
    mock.module('../../app/Ops/settings', () => ({
      ...settings,
      setting: async (key: string) => (key === 'registration' && registrationClosed ? 'closed' : await settings.setting(key as any)),
    }))

    const social = { ...(await import('../../app/Actions/Auth/social')) }
    mock.module('../../app/Actions/Auth/social', () => ({
      ...social,
      providerFor: (name: unknown) => (name === 'github'
        ? { getAccessToken: async () => 'provider-token', getUserByToken: async () => nextProfile }
        : null),
    }))

    const { serveForTest } = await import('../helpers/server')
    const served = await serveForTest()
    server = served.server
    port = served.port

    available = true
  }
  catch (error) {
    console.warn(`[account-security-gaps] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 120_000)

afterAll(async () => {
  const database = db()

  try {
    if (!database)
      return

    const users = created.userIds

    for (const id of created.pullRequestIds) {
      await database.deleteFrom('pull_request_reviewers').where('pull_request_id', '=', id).execute()
      await database.deleteFrom('pull_requests').where('id', '=', id).execute()
    }

    if (created.tokenIds.length > 0) {
      await database.deleteFrom('access_token_permissions').where('access_token_id', 'in', created.tokenIds).execute()
      await database.deleteFrom('access_token_repositories').where('access_token_id', 'in', created.tokenIds).execute()
    }

    if (users.length > 0) {
      // Rotation makes a token this file did not insert itself, so the rows are
      // found by owner - every owner here is a user this file made.
      const tokens: any[] = await database.selectFrom('access_tokens').select(['id']).where('user_id', 'in', users).execute()
      const tokenIds = tokens.map((row: any) => Number(row.id))

      if (tokenIds.length > 0) {
        await database.deleteFrom('access_token_permissions').where('access_token_id', 'in', tokenIds).execute()
        await database.deleteFrom('access_token_repositories').where('access_token_id', 'in', tokenIds).execute()
        await database.deleteFrom('access_tokens').where('id', 'in', tokenIds).execute()
      }
    }

    for (const id of created.repositoryIds)
      await database.deleteFrom('repositories').where('id', '=', id).execute()

    for (const id of created.organizationIds) {
      await database.deleteFrom('org_members').where('organization_id', '=', id).execute()
      await database.deleteFrom('organizations').where('id', '=', id).execute()
    }

    if (users.length > 0) {
      await database.deleteFrom('sso_identities').where('user_id', 'in', users).execute()
      await database.deleteFrom('passkeys').where('user_id', 'in', users).execute()
      await database.deleteFrom('webauthn_challenges').where('user_id', 'in', users).execute()
      await database.deleteFrom('recovery_codes').where('user_id', 'in', users).execute()
      await database.deleteFrom('audit_events').where('actor_id', 'in', users).execute()
      await database.deleteFrom('notifications').where('user_id', 'in', users).execute()
      await database.deleteFrom('user_emails').where('user_id', 'in', users).execute()

      const oauth: any[] = await database.selectFrom('oauth_access_tokens').select(['id']).where('user_id', 'in', users).execute()
      if (oauth.length > 0)
        await database.deleteFrom('oauth_refresh_tokens').where('access_token_id', 'in', oauth.map((row: any) => Number(row.id))).execute()
      await database.deleteFrom('oauth_access_tokens').where('user_id', 'in', users).execute()

      try {
        await database.deleteFrom('sessions').where('user_id', 'in', users).execute()
      }
      catch {
        // Only the browser-session leg writes here, and only on the old code.
      }

      await database.deleteFrom('users').where('id', 'in', users).execute()
    }

    for (const email of created.emails)
      await database.deleteFrom('password_resets').where('email', '=', email).execute()
  }
  finally {
    server?.stop?.()
  }
}, 60_000)

/** A provider identity, through the real provisioning, and the account it landed on. */
async function provision(profile: Record<string, unknown>): Promise<{ userId: number, created: boolean } | { refused: string }> {
  const { provisionFromSocial } = await import('../../app/Actions/Auth/social')
  const answer: any = await provisionFromSocial('github', {
    id: unique('ghid'),
    nickname: unique('gh'),
    name: 'Provider Person',
    email: null,
    emailVerified: null,
    avatar: null,
    ...profile,
  } as any)

  if ('userId' in answer && answer.created)
    created.userIds.push(Number(answer.userId))

  return answer
}

describe('linking a provider identity by email', () => {
  test('does not link to a local account that never proved the address', async () => {
    if (!available)
      return

    // Registered first, by somebody who never read that mailbox.
    const squatter = await makeUser('squat')

    const answer: any = await provision({ email: squatter.email, emailVerified: true })

    expect(answer.userId).toBeGreaterThan(0)
    expect(answer.userId).not.toBe(squatter.id)
    expect(answer.created).toBe(true)
  }, 30_000)

  test('still links to one that did', async () => {
    if (!available)
      return

    const owner = await makeUser('owned', { email_verified_at: new Date().toISOString() })

    const answer: any = await provision({ email: owner.email, emailVerified: true })

    expect(answer.userId).toBe(owner.id)
    expect(answer.created).toBe(false)
  }, 30_000)

  test('a new account does not take an address the provider did not verify', async () => {
    if (!available)
      return

    const email = `${unique('unproven')}@example.com`
    created.emails.push(email)

    const answer: any = await provision({ email, emailVerified: false })
    const row: any = await db().selectFrom('users').select(['email', 'email_verified_at']).where('id', '=', answer.userId).executeTakeFirst()

    // Written, it would reserve the address against its real owner.
    expect(String(row.email)).not.toBe(email)
    expect(await (await import('../../app/Actions/Identity/emails')).emailIsTaken(email)).toBe(false)
  }, 30_000)

  test('one the provider did verify is recorded as verified', async () => {
    if (!available)
      return

    const email = `${unique('proven')}@example.com`
    created.emails.push(email)

    const answer: any = await provision({ email, emailVerified: true })
    const row: any = await db().selectFrom('users').select(['email', 'email_verified_at']).where('id', '=', answer.userId).executeTakeFirst()

    expect(String(row.email)).toBe(email)
    expect(row.email_verified_at).toBeTruthy()
  }, 30_000)
})

describe('social sign-in on a closed instance', () => {
  test('makes no new account', async () => {
    if (!available)
      return

    registrationClosed = true
    try {
      const before: any = await db().selectFrom('users').select(['id']).orderBy('id', 'desc').limit(1).executeTakeFirst()
      const answer: any = await provision({ email: `${unique('closed')}@example.com`, emailVerified: true })

      expect(answer.refused).toBeTruthy()

      const after: any = await db().selectFrom('users').select(['id']).orderBy('id', 'desc').limit(1).executeTakeFirst()
      // Nothing written by this call. Other suites may write concurrently, so
      // the check is that the refusal carries no account, as well as the count.
      expect(answer.userId ?? 0).toBe(0)
      if (Number(after?.id) !== Number(before?.id))
        expect(answer.created ?? false).toBe(false)
    }
    finally {
      registrationClosed = false
    }
  }, 30_000)

  test('still signs in an identity that is already linked', async () => {
    if (!available)
      return

    const linked = await makeUser('linked')
    const subject = unique('ghsub')
    await db().insertInto('sso_identities').values({
      user_id: linked.id, issuer: 'social:github', subject, email: null, groups: '[]', last_seen_at: new Date().toISOString(),
    }).execute()

    registrationClosed = true
    try {
      const answer: any = await provision({ id: subject })

      expect(answer.userId).toBe(linked.id)
    }
    finally {
      registrationClosed = false
    }
  }, 30_000)
})

describe('social sign-in and the second factor', () => {
  test('asks for the code before any session exists, and the code finishes it', async () => {
    if (!available)
      return

    const person = await userWithTotp('sfa')
    const subject = unique('ghsub')
    await db().insertInto('sso_identities').values({
      user_id: person.id, issuer: 'social:github', subject, email: null, groups: '[]', last_seen_at: new Date().toISOString(),
    }).execute()

    nextProfile = { id: subject, nickname: person.handle, name: 'Second Factor', email: null, emailVerified: null, avatar: null }

    const { STATE_COOKIE } = await import('../../app/Actions/Auth/SocialRedirectAction')
    const callback: any = (await import('../../app/Actions/Auth/SocialCallbackAction')).default
    const state = unique('state')

    const answer = await callback.handle(sessionRequest(0, { code: 'provider-code', state }, {
      accept: 'text/html',
      cookie: `${STATE_COOKIE}=${encodeURIComponent(`${state}:/reviews`)}`,
      url: `http://reviewos.test/api/auth/github/callback?code=provider-code&state=${state}`,
    }))

    const location = String(answer.headers.get('location') ?? '')
    const cookies = answer.headers.getSetCookie?.() ?? []

    // To the code step, with the challenge, and with nothing that signs in.
    expect(answer.status).toBe(303)
    expect(location).toStartWith('/login?code=required')
    const challenge = cookies.map((one: string) => /two-factor-challenge=([^;]+)/.exec(one)?.[1]).find(Boolean)
    expect(challenge).toBeTruthy()

    const sessions: any[] = await db().selectFrom('oauth_access_tokens').select(['id']).where('user_id', '=', person.id).execute()
    expect(sessions.length).toBe(0)

    // The second leg is the ordinary one: the code and the cookie, no password.
    const login: any = (await import('../../app/Actions/Auth/LoginAction')).default
    const finished = await json(await login.handle(sessionRequest(0, { code: await currentCode(person.secret) }, {
      cookie: `two-factor-challenge=${challenge}`,
    })))

    expect(finished.status).toBe(200)
    expect(finished.body?.access_token).toBeTruthy()
  }, 30_000)
})

describe('turning two-factor off', () => {
  test('counts toward the lockout like a sign-in does', async () => {
    if (!available)
      return

    const person = await userWithTotp('tfo')
    const action: any = (await import('../../app/Actions/Auth/TwoFactorAction')).default
    const right = await currentCode(person.secret)
    const wrong = right === '000000' ? '111111' : '000000'

    for (let attempt = 0; attempt < 5; attempt += 1)
      expect((await json(await action.handle(sessionRequest(person.id, { operation: 'disable', code: wrong })))).status).toBe(422)

    // The sixth guess is the right one, and it is too late: that is what a
    // lockout is. Checked bare, a stolen session could guess forever.
    const sixth = await json(await action.handle(sessionRequest(person.id, { operation: 'disable', code: right })))

    expect(sixth.status).toBe(429)

    const row: any = await db().selectFrom('users').select(['two_factor_enabled']).where('id', '=', person.id).executeTakeFirst()
    expect(Boolean(row.two_factor_enabled)).toBe(true)
  }, 30_000)

  test('does not take a code that was already spent', async () => {
    if (!available)
      return

    const person = await userWithTotp('tfr')
    const action: any = (await import('../../app/Actions/Auth/TwoFactorAction')).default
    const code = await currentCode(person.secret)

    expect((await json(await action.handle(sessionRequest(person.id, { operation: 'recovery-codes', code })))).status).toBe(200)
    expect((await json(await action.handle(sessionRequest(person.id, { operation: 'disable', code })))).status).toBe(422)
  }, 30_000)

  test('the route is throttled', async () => {
    const routes = await Bun.file(`${import.meta.dir}/../../routes/api.ts`).text()

    expect(routes).toMatch(/route\.post\('\/user\/two-factor', 'Actions\/Auth\/TwoFactorAction'\)[^\n]*throttle:/)
    expect(routes).toMatch(/route\.post\('\/user\/passkeys', 'Actions\/Auth\/PasskeyAction'\)[^\n]*throttle:/)
  })
})

describe('passkeys and the second factor', () => {
  test('one cannot be removed with only a session', async () => {
    if (!available)
      return

    const person = await userWithTotp('pkr')
    const { issueRecoveryCodes } = await import('../../app/Actions/Auth/twoFactor')
    const codes = await issueRecoveryCodes(person.id)
    const id = unique('cred')

    await db().insertInto('passkeys').values({
      id,
      user_id: person.id,
      webauthn_user_id: String(person.id),
      cred_public_key: Buffer.from(new Uint8Array(8)).toString('base64'),
      counter: 0,
      credential_type: 'public-key',
      device_type: 'singleDevice',
      backup_eligible: false,
      backup_status: false,
      transports: '[]',
    }).execute()

    const action: any = (await import('../../app/Actions/Auth/PasskeyAction')).default

    const bare = await json(await action.handle(sessionRequest(person.id, { operation: 'remove', id })))
    expect(bare.status).toBe(403)
    expect(await db().selectFrom('passkeys').select(['id']).where('id', '=', id).executeTakeFirst()).toBeDefined()

    const confirmed = await json(await action.handle(sessionRequest(person.id, { operation: 'remove', id, code: codes[0] })))
    expect(confirmed.body?.removed).toBe(true)
  }, 30_000)

  test('one cannot be added with only a session, once the account has a factor', async () => {
    if (!available)
      return

    const person = await userWithTotp('pka')
    const { issueRecoveryCodes } = await import('../../app/Actions/Auth/twoFactor')
    const codes = await issueRecoveryCodes(person.id)
    const action: any = (await import('../../app/Actions/Auth/PasskeyAction')).default

    expect((await json(await action.handle(sessionRequest(person.id, { operation: 'options' })))).status).toBe(403)
    expect((await json(await action.handle(sessionRequest(person.id, { operation: 'options', code: codes[1] })))).body?.options).toBeTruthy()
  }, 30_000)

  test('the first one needs nothing, because there is nothing to prove yet', async () => {
    if (!available)
      return

    const person = await makeUser('pkf')
    const action: any = (await import('../../app/Actions/Auth/PasskeyAction')).default

    expect((await json(await action.handle(sessionRequest(person.id, { operation: 'options' })))).body?.options).toBeTruthy()
  }, 30_000)
})

describe('a password reset', () => {
  test('revokes this instance\'s own access tokens too', async () => {
    if (!available)
      return

    const person = await makeUser('pwt')
    const token = await issueToken(person.id, 'all', [['contents', 'read']])

    const { makeHash } = await import('@stacksjs/security')
    const { sqlDateTime } = await import('@stacksjs/database')
    const plain = unique('reset-token')

    await db().insertInto('password_resets').values({
      email: person.email,
      token: await makeHash(plain, { algorithm: 'bcrypt' }),
      expires_at: sqlDateTime(new Date(Date.now() + 60 * 60 * 1000)),
    }).execute()

    const action: any = (await import('../../app/Actions/Auth/PasswordResetAction')).default
    const answer = await json(await action.handle(sessionRequest(0, {
      email: person.email, operation: 'reset', token: plain, password: 'a-long-enough-password',
    })))

    expect(answer.status).toBe(200)

    const row: any = await db().selectFrom('access_tokens').select(['revoked_at']).where('id', '=', token.id).executeTakeFirst()
    expect(row.revoked_at).toBeTruthy()

    // And it no longer authenticates anything.
    expect((await call('GET', '/api/reviews/queue', token.token)).status).toBe(401)
  }, 30_000)
})

describe('narrow access tokens', () => {
  test('cannot reach the account endpoints or the inbox', async () => {
    if (!available)
      return

    const person = await makeUser('tok')
    const repository = await makeRepository('user', person.id)
    const token = await issueToken(person.id, 'selected', [['contents', 'read'], ['issues', 'read']], [repository])

    const refused: [string, string, Record<string, unknown>?][] = [
      ['GET', '/api/user/notifications'],
      ['POST', '/api/user/notifications/read', { mark_all: '1' }],
      ['POST', '/api/user/notifications/mutes', { subject_type: 'pull_request', subject_id: 1 }],
      ['POST', '/api/user/notifications/preferences', { event: 'review_requested', channel: 'email', delivery: 'off' }],
      ['POST', '/api/user/notifications/schedule', { timezone: 'UTC' }],
      ['POST', '/api/user/notifications/push', { endpoint: 'https://push.example.com/x', p256dh: 'a', auth: 'b' }],
      ['POST', '/api/user/notifications/push/test', {}],
      ['GET', '/api/user/tokens'],
      ['GET', '/api/feed'],
    ]

    for (const [method, path, body] of refused) {
      const answer = await call(method, path, token.token, body)
      expect(`${method} ${path} ${answer.status}`).toBe(`${method} ${path} 403`)
    }
  }, 60_000)

  test('read only the part of the review queue they reach', async () => {
    if (!available)
      return

    const person = await makeUser('rq')
    const reached = await makeRepository('user', person.id)
    const other = await makeRepository('user', person.id)

    const open = async (repositoryId: number): Promise<number> => {
      const row: any = await db().insertInto('pull_requests').values({
        repository_id: repositoryId,
        number: 1,
        title: unique('queued '),
        body: 'Opened by the account security gaps test.',
        author_id: person.id,
        state: 'open',
        head_branch: 'change',
        head_sha: 'a'.repeat(40),
        base_branch: 'main',
        base_sha: 'b'.repeat(40),
        draft: false,
        additions: 1,
        deletions: 1,
        changed_files: 1,
      }).returning(['id']).executeTakeFirst()

      const id = Number(row.id)
      created.pullRequestIds.push(id)
      await db().insertInto('pull_request_reviewers').values({
        pull_request_id: id, reviewer_type: 'user', reviewer_id: person.id, from_code_owners: false, responded_at: null,
      }).execute()

      return id
    }

    const inReach = await open(reached)
    const outOfReach = await open(other)

    const narrow = await issueToken(person.id, 'selected', [['contents', 'read']], [reached])
    const wide = await issueToken(person.id, 'all', [['contents', 'read']])
    const unreadable = await issueToken(person.id, 'all', [['issues', 'read']])

    const ids = (body: any) => (body?.waiting_on_you ?? []).map((entry: any) => Number(entry.pullRequestId))

    const narrowAnswer = await call('GET', '/api/reviews/queue', narrow.token)
    expect(narrowAnswer.status).toBe(200)
    expect(ids(narrowAnswer.body)).toContain(inReach)
    expect(ids(narrowAnswer.body)).not.toContain(outOfReach)
    expect((narrowAnswer.body?.waiting_on_others ?? []).map((entry: any) => Number(entry.pullRequestId))).not.toContain(outOfReach)

    // The control: a token reaching everything sees both.
    const wideAnswer = await call('GET', '/api/reviews/queue', wide.token)
    expect(ids(wideAnswer.body)).toContain(inReach)
    expect(ids(wideAnswer.body)).toContain(outOfReach)

    // One that may not read repository contents reads no pull request.
    expect(ids((await call('GET', '/api/reviews/queue', unreadable.token)).body)).toEqual([])
  }, 60_000)
})

describe('rotating a token', () => {
  test('keeps its hourly caps', async () => {
    if (!available)
      return

    const person = await makeUser('rot')
    const token = await issueToken(person.id, 'all', [['pull_requests', 'write']], [], {
      limit_pull_requests_per_hour: 3,
      limit_comments_per_hour: 7,
      limit_reviews_per_hour: 11,
    })

    const action: any = (await import('../../app/Actions/Tokens/RotateTokenAction')).default
    const answer = await json(await action.handle(sessionRequest(person.id, { id: token.id })))

    expect(answer.status).toBe(201)

    const replacement: any = await db()
      .selectFrom('access_tokens')
      .select(['limit_pull_requests_per_hour', 'limit_comments_per_hour', 'limit_reviews_per_hour'])
      .where('id', '=', Number(answer.body?.id))
      .executeTakeFirst()

    expect(Number(replacement.limit_pull_requests_per_hour)).toBe(3)
    expect(Number(replacement.limit_comments_per_hour)).toBe(7)
    expect(Number(replacement.limit_reviews_per_hour)).toBe(11)
  }, 30_000)
})

describe('a pending invitation', () => {
  test('is not membership when a token is issued', async () => {
    if (!available)
      return

    const person = await makeUser('inv')
    const organization = await makeOrganization()
    await db().insertInto('org_members').values({ organization_id: organization, user_id: person.id, role: 'member', joined_at: null }).execute()

    const { issueAccessToken, readableRepositories } = await import('../../app/Actions/Tokens/issue')

    const issued: any = await issueAccessToken({
      userId: person.id,
      actorId: person.id,
      name: 'pending invitation',
      selection: 'organization',
      organizationId: organization,
      permissions: [{ scope: 'contents', level: 'read' }],
    } as any)

    expect(issued.ok).toBe(false)

    const repository = await makeRepository('organization', organization)
    expect(await readableRepositories([repository], person.id)).toEqual([])

    // Accepted, both answers change - so the refusal above is about the
    // invitation and not about something else in the fixture.
    await db().updateTable('org_members').set({ joined_at: new Date().toISOString() }).where('organization_id', '=', organization).where('user_id', '=', person.id).execute()
    expect(await readableRepositories([repository], person.id)).toEqual([repository])
  }, 30_000)
})

describe('an organization that requires a second factor', () => {
  test('withholds the role from a member without one, for managing it too', async () => {
    if (!available)
      return

    const { organizationMembershipOf, organizationRoleOf } = await import('../../app/Actions/Identity/lookup')
    const organization = await makeOrganization(true)
    const lacking = await makeUser('orgnf')
    const withTotp = await userWithTotp('orgtf')
    const withPasskey = await makeUser('orgpk')

    for (const id of [lacking.id, withTotp.id, withPasskey.id])
      await db().insertInto('org_members').values({ organization_id: organization, user_id: id, role: 'owner', joined_at: new Date().toISOString() }).execute()

    await db().insertInto('passkeys').values({
      id: unique('cred'),
      user_id: withPasskey.id,
      webauthn_user_id: String(withPasskey.id),
      cred_public_key: Buffer.from(new Uint8Array(8)).toString('base64'),
      counter: 0,
      credential_type: 'public-key',
      device_type: 'singleDevice',
      backup_eligible: false,
      backup_status: false,
      transports: '[]',
    }).execute()

    expect(await organizationRoleOf(organization, lacking.id)).toBeNull()
    expect(await organizationRoleOf(organization, withTotp.id)).toBe('owner')
    // A passkey is a second factor, and the stronger one.
    expect(await organizationRoleOf(organization, withPasskey.id)).toBe('owner')

    // Still a member, for the callers asking that about somebody else.
    expect(await organizationMembershipOf(organization, lacking.id)).toBe('owner')

    await db().updateTable('organizations').set({ require_two_factor: false }).where('id', '=', organization).execute()
    expect(await organizationRoleOf(organization, lacking.id)).toBe('owner')
  }, 30_000)

  /*
   * Managing such a member asks whether they are one, not whether they hold
   * their role right now. Asked the second way, an owner could not change
   * the role of, or remove, the very people the policy was about.
   */
  test('an owner can still manage a member who lacks one', async () => {
    if (!available)
      return

    const organization = await makeOrganization(true)
    const owner = await userWithTotp('orgown')
    const lacking = await makeUser('orglk')

    await db().insertInto('org_members').values({ organization_id: organization, user_id: owner.id, role: 'owner', joined_at: new Date().toISOString() }).execute()
    await db().insertInto('org_members').values({ organization_id: organization, user_id: lacking.id, role: 'member', joined_at: new Date().toISOString() }).execute()

    const token = await issueToken(owner.id, 'all', [['members', 'write']])
    const changed = await call('POST', '/api/orgs/members/role', token.token, { organization_id: organization, user_id: lacking.id, role: 'admin' })
    expect(changed.status).toBe(200)

    const row: any = await db().selectFrom('org_members').select(['role']).where('organization_id', '=', organization).where('user_id', '=', lacking.id).executeTakeFirst()
    expect(row?.role).toBe('admin')
  }, 30_000)
})

describe('the sign-in page', () => {
  test('has somewhere to type the code it asked for', async () => {
    if (!available)
      return

    const answer = await fetch(`http://127.0.0.1:${port}/login?code=required&next=%2Freviews`, { headers: { Accept: 'text/html' } })
    const html = await answer.text()

    expect(answer.status).toBe(200)
    expect(html).toMatch(/<input[^>]*name="code"/)
    // The second post carries no password: the challenge cookie stands for it.
    expect(html).not.toMatch(/<input[^>]*name="password"/)
    expect(html).toContain('action="/api/auth/login"')
  }, 30_000)

  test('the ordinary form is unchanged', async () => {
    if (!available)
      return

    const html = await (await fetch(`http://127.0.0.1:${port}/login`, { headers: { Accept: 'text/html' } })).text()

    expect(html).toMatch(/<input[^>]*name="password"/)
    expect(html).not.toMatch(/<input[^>]*name="code"/)
  }, 30_000)
})
