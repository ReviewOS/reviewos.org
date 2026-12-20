// What a fine-grained token may do outside a repository.
//
// The `auth` middleware answers a `ros_` bearer with its owner, and until the
// guard existed every account and organization endpoint acted on that answer
// alone: a token carrying `issues: read` on one repository could mint its owner
// an admin token, add an SSH key, or delete an organization. These tests pin
// the two rules that replaced that - account endpoints refuse every token,
// organization endpoints apply the organization scopes and the token's reach -
// and that every endpoint in each class actually asks.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { tokenReachesOrganization } from '../../app/TokenScopes'
import { accessTokenAllowsInOrganization, presentsAccessToken, refuseAccessToken } from '../../app/Actions/Tokens/guard'
import { cliGrantRedemption, sealCliGrant } from '../../app/Actions/Tokens/cliLogin'

/** A request the middleware has already resolved, as `Auth.ts` leaves it. */
function requestWith(token: unknown, bearer = ''): any {
  return {
    __fineGrainedToken: token,
    bearerToken: () => bearer,
    headers: new Headers(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    header: () => null,
  }
}

function token(overrides: Record<string, unknown> = {}): any {
  return {
    tokenId: 7,
    userId: 1,
    grants: [{ scope: 'issues', level: 'read' }],
    reach: { selection: 'selected', repositoryIds: [3] },
    limits: { pull_requests: null, comments: null, reviews: null },
    ...overrides,
  }
}

describe('which organizations a token reaches', () => {
  test('all reaches every organization, as it says', () => {
    expect(tokenReachesOrganization({ selection: 'all' }, 4)).toBe(true)
  })

  test('organization reaches the one it names and no other', () => {
    expect(tokenReachesOrganization({ selection: 'organization', organizationId: 4 }, 4)).toBe(true)
    expect(tokenReachesOrganization({ selection: 'organization', organizationId: 4 }, 5)).toBe(false)
  })

  test('selected reaches no organization, even one owning a selected repository', () => {
    // "May push to these two" is not "may administer whoever owns them".
    expect(tokenReachesOrganization({ selection: 'selected', repositoryIds: [3] }, 4)).toBe(false)
  })

  test('a missing organization id reaches nothing', () => {
    expect(tokenReachesOrganization({ selection: 'organization', organizationId: null }, 0)).toBe(false)
  })
})

describe('telling a token from a session', () => {
  test('a resolved token is a token', async () => {
    expect(await presentsAccessToken(requestWith(token()))).toMatchObject({ tokenId: 7 })
  })

  test('no token is a session, and is not narrowed', async () => {
    expect(await presentsAccessToken(requestWith(null))).toBeNull()
  })

  test('a rejected token is still a token, never a session', async () => {
    expect(await presentsAccessToken(requestWith('rejected'))).toBe('rejected')
  })

  test('a ros_ bearer with no stash is a token', async () => {
    expect(await presentsAccessToken(requestWith(null, 'ros_abc'))).toBe('rejected')
  })

  test('a framework bearer is a session', async () => {
    expect(await presentsAccessToken(requestWith(null, '12|framework-token'))).toBeNull()
  })
})

describe('the account is refused to every token', () => {
  test('a narrow token is refused', async () => {
    const refused = await refuseAccessToken(requestWith(token()))
    expect(refused?.status).toBe(403)
  })

  test('so is a token carrying every scope', async () => {
    const everything = token({
      grants: [{ scope: 'administration', level: 'admin' }, { scope: 'organization_administration', level: 'admin' }],
      reach: { selection: 'all' },
    })

    expect((await refuseAccessToken(requestWith(everything)))?.status).toBe(403)
  })

  test('a session carries on', async () => {
    expect(await refuseAccessToken(requestWith(null))).toBeNull()
  })
})

describe('an organization is decided by the organization scopes and the reach', () => {
  test('a session is not narrowed: the role decides', async () => {
    expect(await accessTokenAllowsInOrganization(requestWith(null), 4, 'organization:delete')).toBe(true)
  })

  test('a repository token cannot act on an organization', async () => {
    expect(await accessTokenAllowsInOrganization(requestWith(token()), 4, 'members:manage')).toBe(false)
  })

  test('the right scope at the right level, reaching the organization, is enough', async () => {
    const members = token({ grants: [{ scope: 'members', level: 'write' }], reach: { selection: 'organization', organizationId: 4 } })

    expect(await accessTokenAllowsInOrganization(requestWith(members), 4, 'members:manage')).toBe(true)
    expect(await accessTokenAllowsInOrganization(requestWith(members), 4, 'organization:delete')).toBe(false)
  })

  test('the right scope for a different organization is not', async () => {
    const elsewhere = token({ grants: [{ scope: 'members', level: 'write' }], reach: { selection: 'organization', organizationId: 9 } })

    expect(await accessTokenAllowsInOrganization(requestWith(elsewhere), 4, 'members:manage')).toBe(false)
  })

  test('a read grant does not manage', async () => {
    const reader = token({ grants: [{ scope: 'members', level: 'read' }], reach: { selection: 'all' } })

    expect(await accessTokenAllowsInOrganization(requestWith(reader), 4, 'members:view')).toBe(true)
    expect(await accessTokenAllowsInOrganization(requestWith(reader), 4, 'members:manage')).toBe(false)
  })

  test('a rejected token is refused', async () => {
    expect(await accessTokenAllowsInOrganization(requestWith('rejected'), 4, 'members:view')).toBe(false)
  })
})

/*
 * The guard is only as good as the endpoints that call it. Every one of these
 * acted with the owner's full authority for a token before, so each is pinned
 * by name: a new account endpoint that forgets the guard should be added here
 * and fail.
 */
describe('every endpoint asks', () => {
  const source = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')

  const account = [
    'app/Actions/Tokens/CreateTokenAction.ts',
    'app/Actions/Tokens/RotateTokenAction.ts',
    'app/Actions/Keys/AddSshKeyAction.ts',
    'app/Actions/Keys/DeleteSshKeyAction.ts',
    'app/Actions/Keys/AddGpgKeyAction.ts',
    'app/Actions/Keys/DeleteGpgKeyAction.ts',
    'app/Actions/Auth/TwoFactorAction.ts',
    'app/Actions/Auth/PasskeyAction.ts',
    'app/Actions/Auth/SessionsAction.ts',
    'app/Actions/Atproto/AtprotoLinkAction.ts',
    'app/Actions/Org/CreateOrganizationAction.ts',
    'app/Actions/Org/AcceptInviteAction.ts',
    'app/Actions/Org/SetMembershipVisibilityAction.ts',
    'app/Actions/Profile/UpdateProfileAction.ts',
    'app/Actions/Mirror/ForgeCredentialAction.ts',
  ]

  for (const path of account) {
    test(`${path} refuses a token`, () => {
      expect(source(path)).toContain('refuseAccessToken(request)')
    })
  }

  const organization = [
    'app/Middleware/OrgCan.ts',
    'app/Actions/Org/ChangeMemberRoleAction.ts',
    'app/Actions/Org/RemoveMemberAction.ts',
    'app/Actions/Org/InviteMemberAction.ts',
    'app/Actions/Org/UpdateOrganizationAction.ts',
    'app/Actions/Org/DeleteOrganizationAction.ts',
    'app/Actions/Org/CreateMachineAccountAction.ts',
    'app/Actions/Team/ManageTeamAction.ts',
    'app/Actions/Team/ManageTeamMemberAction.ts',
    'app/Actions/Tokens/ListOrganizationTokensAction.ts',
  ]

  for (const path of organization) {
    test(`${path} applies the organization scopes`, () => {
      expect(source(path)).toContain('accessTokenAllowsInOrganization(request, organizationId')
    })
  }

  // An administrator's token needs `instance_administration` there, asked
  // after the administrator check, so anybody else's token still gets the 404
  // that confirms nothing.
  for (const path of ['app/Actions/Ops/AdminAction.ts', 'app/Actions/Ops/InstanceSettingsAction.ts']) {
    test(`${path} requires the instance scope, after the administrator check`, () => {
      const text = source(path)

      expect(text).toContain('refuseWithoutInstanceAbility(request, ')
      expect(text.indexOf('refuseWithoutInstanceAbility(request, ')).toBeGreaterThan(text.indexOf('if (!user?.is_admin)'))
    })
  }

  test('each admin operation asks for the level its harm warrants', async () => {
    const { instanceAbilityFor } = await import('../../app/Actions/Ops/AdminAction')

    expect(instanceAbilityFor('stats')).toBe('instance:view')
    expect(instanceAbilityFor('users')).toBe('instance:view')
    expect(instanceAbilityFor('retry-job')).toBe('instance:configure')
    expect(instanceAbilityFor('promote')).toBe('instance:administer')
    expect(instanceAbilityFor('deprovision')).toBe('instance:administer')
    expect(instanceAbilityFor('something-new')).toBe('instance:administer')
  })

  test('a webhook secret is generated on update as on create, never chosen', () => {
    const webhook = source('app/Actions/Webhook/ManageWebhookAction.ts')

    expect(webhook).not.toContain(`String(request.get('secret') ?? '') ||`)
    expect(webhook).toContain(`if (String(request.get('secret') ?? '') !== '')`)
    expect(webhook).toContain(`readFlag(request.get('rotate_secret'))`)
  })

  test('a token may revoke itself and nothing else', () => {
    const revoke = source('app/Actions/Tokens/RevokeTokenAction.ts')

    expect(revoke).toContain('presented.tokenId !== id')
  })
})

describe('a command line sign-in is spent once', () => {
  const challenge = 'a'.repeat(43)

  test('the redemption fits the column it is written to', () => {
    const code = sealCliGrant({ userId: 3, challenge, device: 'laptop' })
    const grant = JSON.parse(Buffer.from(code.split('.')[0], 'base64url').toString('utf8'))
    const marker = cliGrantRedemption(grant)

    // `webauthn_challenges.purpose` is VARCHAR(20); a longer value is truncated
    // or refused depending on the engine, and either breaks the uniqueness the
    // redemption relies on.
    expect(marker.purpose.length).toBeLessThanOrEqual(20)
    expect(marker.user_id).toBe(3)
    expect(marker.challenge).toBe(challenge)
    expect(marker.expiresAtMs).toBe(grant.expiresAtMs)
  })

  test('one approval always marks the same row, so a second exchange collides', () => {
    const grant = { userId: 3, challenge, device: 'laptop', expiresAtMs: 1 }

    expect(cliGrantRedemption(grant).purpose).toBe(cliGrantRedemption({ ...grant, expiresAtMs: 2 }).purpose)
  })

  test('two approvals mark different rows, so a second login is not refused', () => {
    const one = cliGrantRedemption({ userId: 3, challenge, device: 'laptop', expiresAtMs: 1 })
    const two = cliGrantRedemption({ userId: 3, challenge: `b${challenge.slice(1)}`, device: 'laptop', expiresAtMs: 1 })

    expect(one.purpose).not.toBe(two.purpose)
  })

  test('and the exchange records the redemption before it issues a token', () => {
    const exchange = readFileSync(new URL('../../app/Actions/Tokens/ExchangeCliLoginAction.ts', import.meta.url), 'utf8')

    expect(exchange.indexOf('await redeem(opened.grant)')).toBeGreaterThan(0)
    expect(exchange.indexOf('await redeem(opened.grant)')).toBeLessThan(exchange.indexOf('await issueAccessToken('))
  })
})
