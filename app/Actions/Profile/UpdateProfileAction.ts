import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { currentUser } from '../Identity/lookup'
import { checkHandle, normalizeHandle } from '../Identity/handles'
import { handleAvailable } from '../Identity/lookup'
import { renameOwner } from '../Git/renameOwner'
import { refuse } from '../Support/forge'
import { refuseAccessToken } from '../Tokens/guard'

/** What a reader may put in each field. Long enough to be useful, short enough to render. */
const LIMITS = { name: 100, bio: 300, location: 100, website: 200 }

/**
 * Edit your own profile.
 *
 * Only your own, and there is no parameter that could say otherwise. An
 * endpoint that takes a user id and checks it against the caller is one where
 * the check can be forgotten; one that has no id cannot be.
 *
 * **Changing a handle moves a page.** `/{handle}` is the profile URL and the
 * first segment of every repository URL under it, so a rename breaks every link
 * anybody has written down - in an issue, in a chat, in a bookmark. It is
 * allowed because people do need it, and the old handle is deliberately *not*
 * released back into the pool by this endpoint: whoever registers it next would
 * inherit every one of those links, which is impersonation handed over by the
 * product.
 */
export default new Action({
  name: 'UpdateProfile',
  description: 'Update the signed-in user\'s profile',
  method: 'POST',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    handle: { rule: schema.string() },
    website: { rule: schema.string() },
  },

  async handle(request: RequestInstance) {
    // An access token cannot manage the account it was issued from, whatever
    // it carries. See `app/Actions/Tokens/guard.ts`.
    const tokenRefusal = await refuseAccessToken(request)
    if (tokenRefusal)
      return tokenRefusal

    const user = await currentUser(request)
    if (!user)
      return refuse(request, 'Unauthenticated', 401)

    const changes: Record<string, unknown> = {}

    for (const field of ['name', 'bio', 'location'] as const) {
      if (request.get(field) !== undefined)
        changes[field] = String(request.get(field) ?? '').trim().slice(0, LIMITS[field])
    }

    if (request.get('website') !== undefined) {
      const website = String(request.get('website') ?? '').trim().slice(0, LIMITS.website)

      // `http` or `https` or nothing. A profile link is rendered as an anchor,
      // and `javascript:` in an anchor on a page every reader visits is stored
      // XSS with a form in front of it.
      if (website && !/^https?:\/\//i.test(website))
        return respond(request, { error: 'A website must start with http:// or https://' }, 422)

      changes.website = website
    }

    const requested = request.get('handle')

    if (requested !== undefined) {
      const handle = normalizeHandle(String(requested))

      if (handle !== user.handle) {
        const shape = checkHandle(handle)

        if (!shape.ok)
          return respond(request, { error: shape.message ?? 'That handle cannot be used.' }, 422)

        /*
         * Through `handleAvailable`, which reads `organizations` as well as
         * `users`.
         *
         * This used to query `users` alone, so a rename could take a handle an
         * organization already owned, while the reverse was refused - every
         * organization path has always gone through this function, and
         * `User.ts` already described it as "the one place that decides
         * whether a handle can be taken". It was, for one of the two
         * namespaces it claimed to cover.
         *
         * What that cost: `/{handle}` resolves to whichever owner
         * `resolveOwner` finds first, so the loser's profile and every
         * repository URL under it becomes unreachable, and which one loses
         * depends on row order. Taking an organization's name is also the same
         * impersonation the consecutive-hyphen rule exists to stop.
         *
         * It re-runs `checkHandle`, which ran immediately above. Deliberate:
         * the shape message is more specific than "taken" and should win, and
         * the function is pure.
         */
        const available = await handleAvailable(handle)

        if (!available.ok)
          return respond(request, { error: available.message ?? 'That handle is taken.' }, 422)

        changes.handle = handle
      }
    }

    if (Object.keys(changes).length === 0)
      return respond(request, { ok: true, unchanged: true }, 200)

    // The handle moves the repositories on disk, so it goes on its own path.
    const { handle: renamed, ...rest } = changes

    if (renamed) {
      const outcome = await renameOwner('user', Number(user.id), String(user.handle), String(renamed))
      if (!outcome.ok)
        return respond(request, { error: outcome.error }, 409)
    }

    if (Object.keys(rest).length > 0) {
      await db
        .updateTable('users')
        .set(rest)
        .where('id', '=', user.id)
        .execute()
    }

    const handle = String(changes.handle ?? user.handle)

    return respond(request, { ok: true, handle }, 200, `/${handle}`)
  },
})

/** A redirect for a form, JSON for everything else. */
function respond(request: any, body: Record<string, unknown>, status: number, location?: string) {
  const accept = String(request?.header?.('accept') ?? request?.headers?.get?.('accept') ?? '')

  if (accept.includes('text/html')) {
    // Errors go back to the form with the reason rather than to a bare status
    // page, so somebody who typed a taken handle can pick another without
    // losing the four fields they filled in first.
    const to = status >= 400
      ? `/settings/profile?error=${encodeURIComponent(String(body.error ?? 'That did not work.'))}`
      : location ?? '/settings/profile'

    return new Response(null, { status: 303, headers: { Location: to } })
  }

  return response.json(body, status)
}
