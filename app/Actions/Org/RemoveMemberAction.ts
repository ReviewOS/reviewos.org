import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { auditEvent } from '../../Audit/events'
import { canInOrganization, wouldOrphanOrganization } from '../../Permissions'
import { auditFrom } from '../Git/audit'
import { currentUser, organizationMembershipOf, organizationRoleOf } from '../Identity/lookup'
import { ownersWithin } from './owners'
import { coerced } from '../inputs'
import { accessTokenAllowsInOrganization, refuseOrganizationToken } from '../Tokens/guard'
import { refuse, succeed } from '../Support/forge'

/**
 * Remove somebody from an organization.
 *
 * Leaving of your own accord is allowed without the manage permission, since
 * nobody should need permission to stop being a member. The last owner still
 * cannot leave, for the same reason they cannot be demoted.
 */
export default new Action({
  name: 'RemoveMember',
  description: 'Remove a member from an organization',
  method: 'DELETE',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    organization_id: { rule: coerced },
    user_id: { rule: schema.number() },
  },

  async handle(request: RequestInstance) {
    const actor = await currentUser(request)
    if (!actor)
      return refuse(request, 'Unauthenticated', 401)

    const organizationId = Number(request.get('organization_id'))
    const memberUserId = Number(request.get('user_id'))
    const leavingSelf = memberUserId === actor.id

    const actorRole = await organizationRoleOf(organizationId, actor.id)
    if (!leavingSelf && !canInOrganization(actorRole, 'members:manage'))
      return refuse(request, 'Forbidden', 403)

    // Asked of a token even when somebody is leaving: leaving needs no role, but
    // a token is only ever an upper bound, and one issued to read issues has
    // no business taking its owner out of an organization. See
    // `app/Actions/Tokens/guard.ts`.
    if (!await accessTokenAllowsInOrganization(request, organizationId, 'members:manage'))
      return refuseOrganizationToken(request, 'members:manage')

    const memberRole = await organizationMembershipOf(organizationId, memberUserId)
    if (!memberRole) {
      /*
       * An invitation not yet accepted. The people page offers "Cancel" on
       * one, and this answered 404 for it, so an invitation sent as owner by
       * mistake could never be taken back. The person managing members may
       * withdraw it, and the person invited may decline it.
       */
      const invited = await db
        .selectFrom('org_members')
        .select(['id'])
        .where('organization_id', '=', organizationId)
        .where('user_id', '=', memberUserId)
        .whereNull('joined_at')
        .executeTakeFirst()

      if (!invited)
        return refuse(request, 'Not a member of this organization', 404)

      await db.deleteFrom('org_members').where('id', '=', Number(invited.id)).execute()

      await auditEvent('member:invitation-withdrawn', {
        subject: { type: 'user', id: memberUserId },
        actorId: actor.id,
        ...await auditFrom(request),
        organizationId,
        detail: { declined: leavingSelf },
      })

      return succeed(request, { ok: true }, leavingSelf ? 'Invitation declined' : 'Invitation withdrawn')
    }

    // Only an owner may remove an owner, for the reason written on
    // `ChangeMemberRoleAction`: `members:manage` reaches admins, and without
    // this an admin could remove every owner but the last.
    if (!leavingSelf && memberRole === 'owner' && actorRole !== 'owner')
      return refuse(request, 'Only an owner can remove another owner', 403)


    /*
     * The membership and every team seat in this organization, together.
     *
     * Deleting only the `org_members` row left the `team_members` rows behind,
     * and `permissionOn` unioned team grants with no membership check - so
     * somebody removed from an organization kept every repository their teams
     * reached, invisibly: they no longer appeared on the people page. One
     * transaction, so a failure between the two cannot leave that state either.
     * `permissionOn` now refuses team grants without an accepted membership as
     * well; this removes the rows so nothing else that reads them is fooled.
     */
    // Counted under a lock on the organization, for the reason written on
    // `ChangeMemberRoleAction`: two owners removing each other at once would
    // otherwise both see two owners and leave none.
    const orphaned = await db.transaction(async (handle: unknown) => {
      const tx: any = handle
      await tx.selectFrom('organizations').select(['id']).where('id', '=', organizationId).lockForUpdate().executeTakeFirst()

      if (wouldOrphanOrganization({ memberRole, ownerCount: await ownersWithin(tx, organizationId), nextRole: null }))
        return true

      const teams: any[] = await tx
        .selectFrom('teams')
        .select(['id'])
        .where('organization_id', '=', organizationId)
        .execute()
      const teamIds = teams.map(row => Number(row.id))

      if (teamIds.length > 0) {
        await tx
          .deleteFrom('team_members')
          .where('user_id', '=', memberUserId)
          .where('team_id', 'in', teamIds)
          .execute()
      }

      await tx
        .deleteFrom('org_members')
        .where('organization_id', '=', organizationId)
        .where('user_id', '=', memberUserId)
        .execute()

      return false
    })

    if (orphaned)
      return refuse(request, leavingSelf ? 'Appoint another owner before leaving' : 'An organization must keep at least one owner', 422)

    // Whether they left or were removed, recorded as a fact rather than left to
    // be inferred from the actor. They are the same row when somebody leaves,
    // and reading a log should not require noticing that.
    await auditEvent('member:removed', {
      subject: { type: 'user', id: memberUserId },
      actorId: actor.id,
      ...await auditFrom(request),
      organizationId,
      detail: { role: memberRole, left: leavingSelf },
    })

    return succeed(request, { ok: true }, 'Member removed')
  },
})
