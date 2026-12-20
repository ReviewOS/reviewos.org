import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { canInOrganization } from '../../Permissions'
import { currentUser, handleAvailable, organizationRoleOf } from '../Identity/lookup'
import { normalizeHandle } from '../Identity/handles'
import { renameOwner } from '../Git/renameOwner'
import { coerced } from '../inputs'
import { accessTokenAllowsInOrganization, refuseOrganizationToken } from '../Tokens/guard'
import { refuse, succeed } from '../Support/forge'

/**
 * Change an organization's profile, and its handle.
 *
 * The handle is the URL segment, so changing it moves the organization's page
 * and every repository URL beneath it. That is a real cost and it is the
 * owner's to pay, but it goes through the same `handleAvailable` as
 * registration: an organization must never be able to take `/settings` or
 * `/explore`, which would make part of the product unreachable and hand its
 * owner a page every reader trusts.
 *
 * Gated on `settings:manage`, which `ORGANIZATION_ABILITIES` puts at owner.
 * There is deliberately no separate, lower rung for the profile fields: an
 * organization's name and description are what every reader sees above its
 * repositories, and an admin appointed to manage members has not been given
 * that. If a lower rung is ever wanted, it belongs in the abilities table where
 * it can be read against the others, not as a second rule here.
 */
export default new Action({
  name: 'UpdateOrganization',
  description: 'Update an organization profile',
  method: 'PUT',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    handle: { rule: schema.string() },
    organization_id: { rule: coerced },
  },

  async handle(request: RequestInstance) {
    const user = await currentUser(request)
    if (!user)
      return refuse(request, 'Unauthenticated', 401)

    const organizationId = Number(request.get('organization_id'))
    const role = await organizationRoleOf(organizationId, user.id)

    if (!canInOrganization(role, 'settings:manage'))
      return refuse(request, 'Forbidden', 403)

    // The role says what the person may do; the token says what this credential
    // may do of it. See `app/Actions/Tokens/guard.ts`.
    if (!await accessTokenAllowsInOrganization(request, organizationId, 'settings:manage'))
      return refuseOrganizationToken(request, 'settings:manage')

    const organization = await db
      .selectFrom('organizations')
      .select(['id', 'handle'])
      .where('id', '=', organizationId)
      .executeTakeFirst()

    if (!organization)
      return refuse(request, 'No such organization', 404)

    const changes: Record<string, string> = {}

    for (const field of ['name', 'description', 'website', 'billing_email'] as const) {
      const value = request.get(field)
      if (value === undefined || value === null)
        continue

      changes[field] = String(value).trim()
    }

    /*
     * A website must start with http or https, the same rule the user profile
     * applies. The field is rendered as an anchor on a page every reader
     * visits, and `javascript:` in that anchor is stored XSS with a form in
     * front of it.
     */
    if (changes.website && !/^https?:\/\//i.test(changes.website))
      return refuse(request, 'A website must start with http:// or https://', 422)

    const requested = request.get('handle')

    if (requested !== undefined && requested !== null) {
      const handle = normalizeHandle(String(requested))

      if (handle !== String(organization.handle)) {
        const available = await handleAvailable(handle)
        if (!available.ok)
          return refuse(request, available.message, 422)

        changes.handle = handle
      }
    }

    if (Object.keys(changes).length === 0)
      return succeed(request, { ok: true, unchanged: true }, 'Nothing to change')

    // The handle moves the repositories on disk, so it goes on its own path.
    const { handle: renamed, ...rest } = changes

    if (renamed) {
      const outcome = await renameOwner('organization', organizationId, String(organization.handle), renamed)
      if (!outcome.ok)
        return refuse(request, outcome.error, 409)
    }

    if (Object.keys(rest).length > 0) {
      await db
        .updateTable('organizations')
        .set(rest)
        .where('id', '=', organizationId)
        .execute()
    }

    return succeed(request, { ok: true, ...changes }, 'Organization updated')
  },
})
