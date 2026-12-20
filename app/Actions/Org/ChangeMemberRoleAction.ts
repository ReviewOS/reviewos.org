import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { auditEvent } from '../../Audit/events'
import { canInOrganization, wouldOrphanOrganization, type OrganizationRole } from '../../Permissions'
import { auditFrom } from '../Git/audit'
import { currentUser, organizationMembershipOf, organizationRoleOf } from '../Identity/lookup'
import { ownersWithin } from './owners'
import { coerced } from '../inputs'
import { accessTokenAllowsInOrganization, refuseOrganizationToken } from '../Tokens/guard'
import { refuse, succeed } from '../Support/forge'

/**
 * Change what a member of an organization may do.
 *
 * Refuses the change that would leave the organization with no owner. That is
 * checked here rather than trusted to the caller because it is unrecoverable:
 * nobody left can appoint a replacement.
 */
export default new Action({
  name: 'ChangeMemberRole',
  description: 'Change an organization member role',
  method: 'PUT',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    organization_id: { rule: coerced },
    role: { rule: schema.string() },
    user_id: { rule: schema.number() },
  },

  async handle(request: RequestInstance) {
    const actor = await currentUser(request)
    if (!actor)
      return refuse(request, 'Unauthenticated', 401)

    const organizationId = Number(request.get('organization_id'))
    const memberUserId = Number(request.get('user_id'))
    const nextRole = String(request.get('role') ?? '') as OrganizationRole

    if (!['owner', 'admin', 'member'].includes(nextRole))
      return refuse(request, 'Unknown role', 422)

    const actorRole = await organizationRoleOf(organizationId, actor.id)
    if (!canInOrganization(actorRole, 'members:manage'))
      return refuse(request, 'Forbidden', 403)

    // The role says what the person may do; the token says what this credential
    // may do of it. See `app/Actions/Tokens/guard.ts`.
    if (!await accessTokenAllowsInOrganization(request, organizationId, 'members:manage'))
      return refuseOrganizationToken(request, 'members:manage')

    // Only an owner may create another owner. An admin promoting itself would
    // be a privilege escalation with extra steps.
    if (nextRole === 'owner' && actorRole !== 'owner')
      return refuse(request, 'Only an owner can appoint another owner', 403)

    const memberRole = await organizationMembershipOf(organizationId, memberUserId)
    if (!memberRole)
      return refuse(request, 'Not a member of this organization', 404)

    /*
     * Only an owner may change an owner.
     *
     * The rule above stopped an admin *making* an owner and said nothing about
     * unmaking one, so an admin could demote every owner but the last and run
     * an organization they were never trusted to run. The orphan check below
     * does not catch it, because it only protects the last owner.
     */
    if (memberRole === 'owner' && actorRole !== 'owner')
      return refuse(request, 'Only an owner can change another owner\'s role', 403)

    /*
     * Counted and written under one lock on the organization.
     *
     * Read-then-write let two owners demote each other in the same instant:
     * each counted two owners, both writes landed, and the organization had
     * none - the state the count exists to prevent, and one nothing in the
     * product can recover from. Locking the organization's row serializes
     * every owner change against it, and the count inside sees the other's
     * write.
     */
    const orphaned = await db.transaction(async (handle: unknown) => {
      const tx: any = handle
      await tx.selectFrom('organizations').select(['id']).where('id', '=', organizationId).lockForUpdate().executeTakeFirst()

      if (wouldOrphanOrganization({ memberRole, ownerCount: await ownersWithin(tx, organizationId), nextRole }))
        return true

      await tx
        .updateTable('org_members')
        .set({ role: nextRole })
        .where('organization_id', '=', organizationId)
        .where('user_id', '=', memberUserId)
        .execute()

      return false
    })

    if (orphaned)
      return refuse(request, 'An organization must keep at least one owner', 422)

    // The role somebody held is as much of the record as the one they hold now:
    // "was made an owner" and "was already an owner" are different sentences,
    // and only one of them explains what happened next.
    await auditEvent('member:role-changed', {
      subject: { type: 'user', id: memberUserId },
      actorId: actor.id,
      ...await auditFrom(request),
      organizationId,
      detail: { from: memberRole, to: nextRole },
    })

    return succeed(request, { ok: true, role: nextRole }, 'Role changed')
  },
})
