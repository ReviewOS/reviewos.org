import { canInOrganization } from '../../Permissions'
import { checkHandle, normalizeHandle } from './handles'

/**
 * Reading identity out of the database.
 *
 * Kept apart from the pure handle rules so those stay testable without a
 * database, and so every action asks the same questions the same way.
 */

export interface OwnerRef {
  kind: 'user' | 'organization'
  id: number
  handle: string
}

/** Whether a handle is free across BOTH namespaces. */
export async function handleAvailable(raw: string): Promise<{ ok: boolean, message?: string }> {
  const check = checkHandle(raw)
  if (!check.ok)
    return { ok: false, message: check.message }

  const handle = normalizeHandle(raw)

  const user = await db.selectFrom('users').select(['id']).where('handle', '=', handle).executeTakeFirst()
  if (user)
    return { ok: false, message: 'That handle is taken.' }

  const organization = await db
    .selectFrom('organizations')
    .select(['id'])
    .where('handle', '=', handle)
    .executeTakeFirst()
  if (organization)
    return { ok: false, message: 'That handle is taken.' }

  return { ok: true }
}

/** Resolve a handle to whoever owns it, user or organization. */
export async function resolveOwner(raw: string): Promise<OwnerRef | null> {
  const handle = normalizeHandle(raw)

  const user = await db.selectFrom('users').select(['id', 'handle']).where('handle', '=', handle).executeTakeFirst()
  if (user)
    return { kind: 'user', id: Number(user.id), handle: String(user.handle) }

  const organization = await db
    .selectFrom('organizations')
    .select(['id', 'handle'])
    .where('handle', '=', handle)
    .executeTakeFirst()
  if (organization)
    return { kind: 'organization', id: Number(organization.id), handle: String(organization.handle) }

  return null
}

/**
 * Resolve `owner/name` to the repository row, or null.
 *
 * The owner is resolved first and the repository is looked up *within* that
 * owner, which is the part that matters: a query on the name alone finds a
 * repository belonging to somebody else, and every page built on it then shows
 * one person's work under another person's handle.
 */
export async function resolveRepository(owner: string, name: string): Promise<any | null> {
  const found = await resolveOwner(owner)
  if (!found)
    return null

  const row = await db
    .selectFrom('repositories')
    .selectAll()
    .where('owner_type', '=', found.kind)
    .where('owner_id', '=', found.id)
    .where('name', '=', name)
    .executeTakeFirst()

  return row ?? null
}

/**
 * Local `owner/name`s somebody probably meant by an `owner/name` that is not here.
 *
 * A mirror keeps its upstream spelling apart from its local one, so a person
 * copying `stacksjs/hq.training` from GitHub is told the repository is
 * `stacks/hq.training` on this instance, rather than only that the name they
 * gave does not exist. After mirrors, the same repository name under any owner.
 */
export async function suggestRepositories(owner: string, name: string, limit = 3): Promise<string[]> {
  if (!owner || !name)
    return []
  const mirrored = await db.selectFrom('repository_mirrors')
    .select(['repository_id'])
    .where('remote_owner', '=', owner)
    .where('remote_name', '=', name)
    .execute()
  const named = await db.selectFrom('repositories')
    .select(['id', 'owner_type', 'owner_id', 'name'])
    .where('name', '=', name)
    .limit(limit)
    .execute()
  const ids = [...new Set([...mirrored.map(row => Number(row.repository_id)), ...named.map(row => Number(row.id))])].slice(0, limit)
  const names: string[] = []
  for (const id of ids) {
    const row: any = named.find(repository => Number(repository.id) === id)
      ?? await db.selectFrom('repositories').select(['id', 'owner_type', 'owner_id', 'name']).where('id', '=', id).executeTakeFirst()
    if (!row)
      continue
    const table = row.owner_type === 'organization' ? 'organizations' : 'users'
    const handle: any = await db.selectFrom(table as 'users').select(['handle']).where('id', '=', Number(row.owner_id)).executeTakeFirst()
    if (handle)
      names.push(`${handle.handle}/${row.name}`)
  }
  return names
}

/**
 * The signed-in user, or null.
 *
 * `request.user()` is filled in by the `auth` middleware, and a route that does
 * not carry that middleware never gets one - which is most of the read
 * endpoints, on purpose: a public repository's issues and files are public, so
 * requiring authentication to reach them would be wrong.
 *
 * The consequence was not obvious and was wrong everywhere. On those routes the
 * `Authorization` header was never looked at, so an authenticated caller was
 * indistinguishable from a stranger, and **every private repository answered
 * 404 to its own owner** through the JSON API. It reads as a permission bug and
 * is really an absent one: there was nobody to permit.
 *
 * So the header is resolved here when the middleware has not already done it.
 * Only the framework's own bearer token, which is exactly what that middleware
 * accepts - the same credential, resolved in the same way, one step later.
 *
 * This application's fine-grained tokens are answered only once the `auth`
 * middleware has verified one and stashed it on the request, and then the
 * answer is its **owner** - which drops the token's reach and grants. That is
 * right for "who", and wrong for "may they": a read-only token scoped to one
 * repository arrives here as everything its owner can do. So an answer from
 * here is identity only. Repository endpoints narrow it in
 * `authorizeRepository`; account endpoints refuse a token outright and
 * organization endpoints apply its organization scopes, both through
 * `app/Actions/Tokens/guard.ts`. An endpoint that acts on this answer alone
 * hands a token its owner's authority.
 */
export async function currentUser(request: any): Promise<{ id: number, handle: string, is_admin: boolean } | null> {
  const { requestToken } = await import('@stacksjs/auth')
  const credential = requestToken(request)
  // An offered bearer/access cookie is authoritative, including when it is
  // invalid. It cannot silently select the account in a secondary cookie.
  // Auth middleware has already verified a fine-grained bearer and retained
  // its grants/reach on this request. Keep that identity without resolving
  // unguarded fine-grained requests as the owner's full authority.
  const fineGrainedId = credential?.startsWith('ros_')
    ? Number(request.__fineGrainedToken?.userId ?? 0)
    : 0
  const id = credential
    ? fineGrainedId || await frameworkCredentialUserId(credential)
    : Number((await request.user?.())?.id ?? 0) || await cookieUserId(request)

  if (!id)
    return null

  const row = await db
    .selectFrom('users')
    .select(['id', 'handle', 'is_admin'])
    .where('id', '=', id)
    .executeTakeFirst()

  if (!row)
    return null

  return { id: Number(row.id), handle: String(row.handle), is_admin: Boolean(row.is_admin) }
}

/** Resolve the framework-selected credential without a second transport fallback. */
async function frameworkCredentialUserId(credential: string): Promise<number> {
  try {
    const { Auth } = await import('@stacksjs/auth')
    return Number((await Auth.getUserFromToken(credential))?.id ?? 0) || 0
  }
  catch { return 0 }
}

/**
 * The user behind a session cookie, for routes with no auth middleware.
 *
 * The same gap the bearer resolution above closes, for the credential a
 * *browser* actually holds. A page signs somebody in with a cookie - that is
 * what `viewerFromCookies` reads on every rendered page - and a `fetch` from
 * that page sends it automatically and sends no `Authorization` header at all.
 * So an endpoint outside the auth middleware saw a stranger, and answered every
 * signed-in reader as though nobody were there.
 *
 * Found on the review-state endpoint, which reported `signed_in: false` to a
 * reader whose cookie was right there on the request, so their progress would
 * never have been read back on any machine. It reads as an empty database and
 * is really an absent identity.
 *
 * Safe on writes because CSRF is not this function's job and never was: the
 * router checks a double-submit token on every non-safe method, so a cookie
 * arriving on a cross-site request cannot be spent here.
 *
 * The exception worth knowing about is `routes/git.ts`, where the wire protocol
 * and the LFS endpoints call `.skipCsrf()` - a git client has no token to
 * double-submit. Those authenticate through `tokenFromBasicAuth` and never
 * reach this function, which is what keeps a browser cookie from being spent on
 * a push. Anything added there that wants a *user* has to keep that true.
 */
async function cookieUserId(request: any): Promise<number> {
  const header = String(
    request.headers?.get?.('cookie') ?? request.header?.('cookie') ?? '',
  )

  if (!header)
    return 0

  const found = await viewerFromCookies(cookieJarFromHeader(header))
  return found?.id ?? 0
}

/**
 * A `Cookie` header, parsed into the record `viewerFromCookies` reads.
 *
 * Exported for the pages served without a parsed cookie jar: the frontend
 * server hands views `__stxServeContext.cookies` ready-made, but a page
 * rendered through `route.serve()`'s file routing gets the raw headers and
 * nothing else, and a view that only asks for the jar renders every reader
 * there as a stranger.
 */
export function cookieJarFromHeader(header: unknown): Record<string, string> {
  const jar: Record<string, string> = {}

  for (const part of String(header ?? '').split(';')) {
    const cut = part.indexOf('=')
    if (cut < 0)
      continue

    try {
      jar[part.slice(0, cut).trim()] = decodeURIComponent(part.slice(cut + 1).trim())
    }
    catch {
      // A malformed escape in one cookie is not a reason to drop the others.
    }
  }

  return jar
}

/**
 * The signed-in user, from cookies rather than from a request object.
 *
 * An stx `<script server>` block has no `request`. What it has is
 * `__stxServeContext`, and the only thing on it that identifies anybody is the
 * `Cookie` header, already parsed. So a page that needs to know who is reading
 * it - to show which reactions are already theirs, to offer an edit link on
 * their own comment - comes through here.
 *
 * The two cookies are the two the auth middleware accepts, checked in the same
 * order, so a page and the endpoint its forms post to never disagree about who
 * is signed in.
 *
 * **Never throws.** stx renders a page with every variable undefined when a
 * server script throws, and reports nothing: the symptom is a blank region or a
 * not-found branch, never a stack trace. An expired cookie is an ordinary state
 * for a page to be in, and it must read as "nobody is signed in" rather than as
 * an empty page.
 */
export async function viewerFromCookies(
  cookies: Record<string, string> | undefined | null,
): Promise<{ id: number, handle: string, is_admin: boolean } | null> {
  if (!cookies)
    return null

  try {
    const { Auth, authCookieName, sessionUser } = await import('@stacksjs/auth')

    const tokenCookie = cookies[authCookieName()]
    const user = tokenCookie
      ? await Auth.getUserFromToken(tokenCookie)
      : (cookies.session_id ? await sessionUser(cookies.session_id) : null)

    if (!user?.id)
      return null

    const row = await db
      .selectFrom('users')
      .select(['id', 'handle', 'is_admin'])
      .where('id', '=', Number(user.id))
      .executeTakeFirst()

    if (!row)
      return null

    return { id: Number(row.id), handle: String(row.handle), is_admin: Boolean(row.is_admin) }
  }
  catch {
    return null
  }
}

/**
 * Somebody's role in an organization, or null when they are not a member.
 *
 * **A pending invitation is not a membership.** An invited row exists with the
 * role it will carry and a null `joined_at`, and the whole point of asking
 * somebody to accept is that they have not yet. Answering with the role before
 * they do would hand out the access the invitation is offering at the moment it
 * is offered, which is not an invitation at all.
 *
 * The filter lives here rather than at each call site because there are dozens
 * of those and one of them will be written without it. This function is the
 * only thing in the codebase that turns an `org_members` row into an answer
 * about what somebody may do.
 */
export async function organizationRoleOf(organizationId: number, userId: number): Promise<'owner' | 'admin' | 'member' | null> {
  const role = await organizationMembershipOf(organizationId, userId)

  /*
   * **An organization that requires a second factor withholds the role from
   * somebody without one.**
   *
   * `permissionOn` already did this for repositories, so a member without
   * two-factor could not push - and could still invite people, change roles,
   * mint organization tokens, edit teams and delete the organization, because
   * every one of those asks here. The requirement is "nobody acts for this
   * organization without a second factor", and the management half was the
   * half left open. Withheld rather than refused at sign-in, as the model
   * says, so the account settings where the factor is turned on stay
   * reachable.
   */
  if (role && !await satisfiesOrganizationFactor(organizationId, userId))
    return null

  return role
}

/**
 * Whether somebody is an accepted member, whatever their second factor.
 *
 * For the callers asking "is this person in the organization" about somebody
 * *else* - removing a member, changing their role, refusing a duplicate
 * invitation - rather than "may this person act". A member without the
 * required factor is still a member: an owner must be able to remove them,
 * and inviting them again must not write a second row.
 */
export async function organizationMembershipOf(organizationId: number, userId: number): Promise<'owner' | 'admin' | 'member' | null> {
  const row = await db
    .selectFrom('org_members')
    .select(['role', 'joined_at'])
    .where('organization_id', '=', organizationId)
    .where('user_id', '=', userId)
    .executeTakeFirst()

  if (!row || !row.joined_at)
    return null

  return (row.role as 'owner' | 'admin' | 'member' | undefined) ?? null
}

/**
 * Whether this person meets the organization's second-factor requirement.
 *
 * Either factor counts. A passkey is the stronger of the two, and an account
 * whose only factor is a passkey is asked for it at every sign-in, so
 * refusing it here would push people from the better factor to the weaker
 * one to satisfy a policy about having one.
 *
 * A read error counts as satisfied, as in `holdsRequiredFactor`: this is a
 * policy on top of an authenticated person, and failing closed on a transient
 * fault would take a whole organization's management away.
 */
export async function satisfiesOrganizationFactor(organizationId: number, userId: number): Promise<boolean> {
  try {
    const organization = await db
      .selectFrom('organizations')
      .select(['require_two_factor'])
      .where('id', '=', organizationId)
      .executeTakeFirst()

    if (!organization?.require_two_factor)
      return true

    const user = await db
      .selectFrom('users')
      .select(['two_factor_enabled'])
      .where('id', '=', userId)
      .executeTakeFirst()

    if (user?.two_factor_enabled)
      return true

    const passkey = await db
      .selectFrom('passkeys')
      .select(['id'])
      .where('user_id', '=', userId)
      .executeTakeFirst()

    return Boolean(passkey)
  }
  catch {
    return true
  }
}

/**
 * How many owners an organization has. Used before removing or demoting one.
 *
 * Counts accepted owners only, for the same reason. An organization whose only
 * owner has been invited and has not accepted has no owner, and treating the
 * invitation as one would let the last real owner demote themselves on the
 * strength of somebody who may never arrive.
 */
export async function organizationOwnerCount(organizationId: number): Promise<number> {
  const rows = await db
    .selectFrom('org_members')
    .select(['id', 'joined_at'])
    .where('organization_id', '=', organizationId)
    .where('role', '=', 'owner')
    .execute()

  return rows.filter((row) => Boolean(row.joined_at)).length
}

/**
 * The owners somebody may create a repository under.
 *
 * Their own account, then the organizations they belong to. The membership
 * check is the same rule the create endpoint enforces, read from the same
 * table: a page that offers an owner the endpoint would refuse is a page that
 * hands somebody a 403 after they have filled in a form.
 */
export async function ownersForCreate(
  user: { id: number, handle: string },
): Promise<{ handle: string, kind: 'user' | 'organization' }[]> {
  const memberships = await db
    .selectFrom('org_members')
    .select(['organization_id', 'role', 'joined_at'])
    .where('user_id', '=', user.id)
    .execute()

  // `joined_at` first, for the reason written on `organizationRoleOf`: a
  // pending invitation is not a membership, and offering somebody an
  // organization they have not joined would have the create endpoint refuse
  // them after they filled in the form - which is the exact failure this
  // function exists to prevent, pointed the other way.
  const allowed = memberships.filter(row => Boolean(row.joined_at)
    && canInOrganization(String(row.role) as any, 'repositories:create'))

  if (allowed.length === 0)
    return [{ handle: user.handle, kind: 'user' }]

  const ids = allowed.map(row => Number(row.organization_id))

  // Scoped to the ids in hand. Reading every organization on the instance to
  // resolve a handful of handles is the query that gets slow first, and it does
  // so on the page somebody opens to create their first repository.
  const organizations = await db
    .selectFrom('organizations')
    .select(['id', 'handle'])
    .where('id', 'in', ids)
    .execute()

  const byId = new Map(organizations.map(row => [Number(row.id), String(row.handle)]))

  return [
    { handle: user.handle, kind: 'user' as const },
    ...allowed
      .map(row => byId.get(Number(row.organization_id)))
      .filter((handle): handle is string => Boolean(handle))
      .sort()
      .map(handle => ({ handle, kind: 'organization' as const })),
  ]
}

/**
 * Who is calling, and with which credential.
 *
 * `currentUser` deliberately refuses to resolve this project's fine-grained
 * tokens: answering "who is this" for one would drop its reach and its grants,
 * handing a read-only token scoped to one repository everything its owner can
 * do. That rule is right for anything repository-scoped, where
 * `authorizeRepository` applies both halves.
 *
 * It is wrong for the endpoints that are not about a repository at all - an
 * operation's status, who am I - where there is no ability to check and the
 * question really is just "who". Those need the token resolved, and they need
 * to know *which* token, because some of them - cancelling - are decided by the
 * credential rather than by the person.
 *
 * So: this returns both, and a caller that ignores `token` gets identity only.
 * Never throws; an unreadable credential is nobody.
 */
export async function currentActor(request: any): Promise<{
  user: { id: number, handle: string, is_admin: boolean } | null
  token: { tokenId: number, userId: number } | null
}> {
  const stashed = request?.__fineGrainedToken

  if (stashed && typeof stashed === 'object') {
    const user = await currentUser(request)

    return {
      user: user ?? await userRow(Number((stashed as any).userId)),
      token: { tokenId: Number((stashed as any).tokenId), userId: Number((stashed as any).userId) },
    }
  }

  try {
    const header = String(
      request?.headers?.get?.('authorization') ?? request?.header?.('authorization') ?? '',
    )

    if (header.startsWith('Bearer ')) {
      const presented = header.slice('Bearer '.length).trim()

      if (presented.startsWith('ros_')) {
        const { authenticateToken } = await import('../Tokens/authenticate')
        const result = await authenticateToken(presented)

        if (result.ok) {
          return {
            user: await userRow(result.token.userId),
            token: { tokenId: result.token.tokenId, userId: result.token.userId },
          }
        }

        // Ours and not valid. Nobody, rather than falling through to the
        // session path - an expired token must not be answered as a stranger.
        return { user: null, token: null }
      }
    }
  }
  catch {
    // An unreadable header is nobody, not an error.
  }

  return { user: await currentUser(request), token: null }
}

/** One user, in the shape the callers above hand around. */
async function userRow(id: number): Promise<{ id: number, handle: string, is_admin: boolean } | null> {
  if (!Number.isInteger(id) || id <= 0)
    return null

  const row = await db
    .selectFrom('users')
    .select(['id', 'handle', 'is_admin'])
    .where('id', '=', id)
    .executeTakeFirst()

  return row ? { id: Number(row.id), handle: String(row.handle), is_admin: Boolean(row.is_admin) } : null
}
