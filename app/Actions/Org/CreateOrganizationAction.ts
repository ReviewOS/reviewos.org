import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { handleAvailable } from '../Identity/lookup'
import { normalizeHandle } from '../Identity/handles'
import { currentUser } from '../Identity/lookup'
import { refuse, succeed } from '../Support/forge'
import { refuseAccessToken } from '../Tokens/guard'

/**
 * Create an organization and make the caller its owner.
 *
 * The organization row and the owner membership are one unit: an organization
 * with no owner cannot be administered by anyone, and cannot be repaired from
 * the interface. If the membership insert fails the organization is removed
 * again rather than left in that state.
 */
export default new Action({
  name: 'CreateOrganization',
  description: 'Create an organization owned by the caller',
  method: 'POST',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    billing_email: { rule: schema.string() },
    description: { rule: schema.string() },
    handle: { rule: schema.string() },
    name: { rule: schema.string() },
  },

  async handle(request: RequestInstance) {
    // Joining, leaving the public list of, or founding an organization is the
    // person's own decision, and no token scope names it. See
    // `app/Actions/Tokens/guard.ts`.
    const tokenRefusal = await refuseAccessToken(request)
    if (tokenRefusal)
      return tokenRefusal

    const user = await currentUser(request)
    if (!user)
      return refuse(request, 'Unauthenticated', 401)

    const handle = normalizeHandle(String(request.get('handle') ?? ''))
    const available = await handleAvailable(handle)
    if (!available.ok)
      return refuse(request, available.message, 422)

    const name = String(request.get('name') ?? '').trim() || handle

    const created = await db
      .insertInto('organizations')
      .values({
        handle,
        name,
        description: String(request.get('description') ?? ''),
        billing_email: String(request.get('billing_email') ?? ''),
      })
      .returning(['id'])
      .executeTakeFirst()

    const organizationId = Number(created?.id)
    if (!organizationId)
      return refuse(request, 'Could not create the organization', 500)

    try {
      await db
        .insertInto('org_members')
        .values({
          organization_id: organizationId,
          user_id: user.id,
          role: 'owner',
          invited_by_id: user.id,
          joined_at: new Date().toISOString(),
        })
        .execute()
    }
    catch (error) {
      // Leave nothing half-built: an organization nobody owns is worse than no
      // organization at all.
      await db.deleteFrom('organizations').where('id', '=', organizationId).execute()
      throw error
    }

    return succeed(request, { id: organizationId, handle, name }, 'Organization created', { status: 201 })
  },
})
