import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { apiError } from '../../Api/errors'
import { auditEvent } from '../../Audit/events'
import { adminRepositories, adminUsers, failedJobs, instanceStats, retryFailedJob } from '../../Ops/admin'
import { auditFrom } from '../Git/audit'
import { currentActor } from '../Identity/lookup'
import { refuseWithoutInstanceAbility } from '../Tokens/guard'

/**
 * The administration surface: what this instance is, and the few levers.
 *
 * One endpoint with an `operation`, like the audit log and the instance
 * settings, and for the same reason each time: **a second endpoint is a second
 * place the administrator check has to be right.** There are five reads and two
 * writes here, and a mistake in the gate on any one of them exposes every
 * private repository on the instance.
 *
 * A stranger gets a 404 rather than a 403. Whether an instance has an
 * administration API is not something to confirm to somebody who may not use
 * it, and the same answer for "not an administrator" and "no such endpoint"
 * means neither can be distinguished by asking.
 *
 * **The levers are deliberately few.** Promote and demote an administrator, and
 * retry a failed job. Everything else an administrator might want - deleting a
 * repository, transferring one, revoking a token - already has an endpoint with
 * its own rules, and duplicating them here would be a second implementation of
 * each rule that has to stay in step. An administration page should mostly be a
 * *window*.
 */
export default new Action({
  name: 'Admin',
  description: 'Instance statistics, accounts, repositories, and the queue',
  method: 'POST',

  validations: {
    operation: { rule: schema.enum(['stats', 'users', 'repositories', 'queue', 'promote', 'demote', 'retry-job', 'deprovision']) },
    handle: { rule: schema.string() },
    search: { rule: schema.string() },
    id: { rule: schema.number() },
    limit: { rule: schema.number() },
  },

  async handle(request: RequestInstance) {
    const { user } = await currentActor(request)

    if (!user?.is_admin)
      return apiError('not_found', 'No such endpoint')

    const operation = String(request.get('operation') ?? 'stats').trim()

    /*
     * A token needs `instance_administration` at the level the operation does -
     * and is asked only once its owner is known to be an administrator, so a
     * token belonging to anybody else still gets the 404 that confirms nothing.
     *
     * `currentActor` resolves a token to its owner, so an administrator's token
     * carrying `issues: read` on one repository used to drive this whole
     * surface. A scripted path (deprovisioning from a SCIM handler, say) now
     * has a scope of its own instead of the owner's whole standing.
     */
    const tokenRefusal = await refuseWithoutInstanceAbility(request, instanceAbilityFor(operation))
    if (tokenRefusal)
      return tokenRefusal
    const limit = Number(request.get('limit')) || 50

    if (operation === 'stats')
      return response.json(await instanceStats())

    if (operation === 'users')
      return response.json({ users: await adminUsers(String(request.get('search') ?? ''), limit) })

    if (operation === 'repositories')
      return response.json({ repositories: await adminRepositories(limit) })

    if (operation === 'queue') {
      const stats = await instanceStats()

      return response.json({ pending: stats.queue, failed: await failedJobs(limit) })
    }

    if (operation === 'promote' || operation === 'demote')
      return await changeAdmin(request, user, operation === 'promote')

    if (operation === 'deprovision')
      return await deprovision(request, user)

    if (operation !== 'retry-job')
      return response.json({ error: `Unknown operation: ${operation}` }, 422)

    const id = Number(request.get('id') ?? 0)

    if (!Number.isInteger(id) || id <= 0)
      return response.json({ error: 'Which job?' }, 422)

    const retried = await retryFailedJob(id)

    if (retried) {
      await auditEvent('admin:job-retried', {
        subject: { type: 'failed_job', id },
        actorId: user.id,
        ...await auditFrom(request),
        detail: { job_id: id },
      })
    }

    // The same answer either way. A second click on the same button is the
    // usual reason a job is not there, and reporting that as a failure teaches
    // people the button is unreliable.
    return response.json({ retried })
  },
})

/**
 * End everything somebody can sign in with, because they have left.
 *
 * The other half of the deprovisioning box: taking a grant away already ends
 * the *reach* of a credential on the next request, and this ends the credential
 * itself - every session, every refresh token, every personal access token.
 *
 * **Here rather than driven by the identity provider**, and that is a
 * deliberate limitation rather than a stopgap. Automatic deprovisioning needs
 * the provider to tell us somebody is gone, which means SCIM or back-channel
 * logout - each a protocol with its own surface, and each pointless without
 * something to call. This is that something: an endpoint an operator, a script,
 * or a future SCIM handler calls with a handle.
 *
 * The account is not deleted. Deleting it would take their review history and
 * every comment they wrote along with it, and "this person has left" is not the
 * same statement as "this work never happened".
 */
async function deprovision(request: any, actor: { id: number }): Promise<Response> {
  const handle = String(request.get('handle') ?? '').trim().toLowerCase()

  if (!handle)
    return response.json({ error: 'Which account?' }, 422)

  const target = await db
    .selectFrom('users')
    .select(['id', 'handle'])
    .where('handle', '=', handle)
    .executeTakeFirst()

  if (!target)
    return response.json({ error: 'No such account' }, 404)

  const { revokeEverything } = await import('../Auth/provision')
  const revoked = await revokeEverything(Number(target.id))

  await auditEvent('sso:deprovisioned', {
    subject: { type: 'user', id: Number(target.id) },
    actorId: actor.id,
    ...await auditFrom(request),
    detail: { handle, ...revoked },
  })

  return response.json({ handle, ...revoked })
}

/**
 * Make somebody an administrator, or stop them being one.
 *
 * The most consequential thing on this page by a distance - an administrator
 * reads every private repository on the instance and every line of the audit
 * log - so it is by handle rather than by id. An id is a number somebody can
 * mistype into a different person; a handle is a name they have to have meant.
 */
async function changeAdmin(request: any, actor: { id: number }, promote: boolean): Promise<Response> {
  const handle = String(request.get('handle') ?? '').trim().toLowerCase()

  if (!handle)
    return response.json({ error: 'Which account?' }, 422)

  const target = await db
    .selectFrom('users')
    .select(['id', 'handle', 'is_admin'])
    .where('handle', '=', handle)
    .executeTakeFirst()

  if (!target)
    return response.json({ error: 'No such account' }, 404)

  /*
   * The last administrator cannot demote themselves.
   *
   * Unrecoverable otherwise: nobody left can promote a replacement, and the fix
   * is an `UPDATE` in `psql` - which is exactly the situation an administration
   * page exists to prevent. The same rule the organization owner count enforces,
   * for the same reason.
   */
  if (!promote) {
    const others = await db
      .selectFrom('users')
      .select(['id'])
      .where('is_admin', '=', true)
      .execute()

    if (others.filter(row => Number(row.id) !== Number(target.id)).length === 0)
      return response.json({ error: 'This instance must keep at least one administrator.' }, 422)
  }

  await db.updateTable('users').set({ is_admin: promote }).where('id', '=', Number(target.id)).execute()

  await auditEvent(promote ? 'admin:granted' : 'admin:revoked', {
    subject: { type: 'user', id: Number(target.id) },
    actorId: actor.id,
    ...await auditFrom(request),
    detail: { handle, was_admin: Boolean(target.is_admin) },
  })

  return response.json({ handle, is_admin: promote })
}

/** What a token has to carry for an operation: looking, running, or people. */
export function instanceAbilityFor(operation: string): 'instance:view' | 'instance:configure' | 'instance:administer' {
  if (['stats', 'users', 'repositories', 'queue'].includes(operation))
    return 'instance:view'

  if (operation === 'retry-job')
    return 'instance:configure'

  // Promote, demote, deprovision - and anything unrecognized, which costs the
  // most to be wrong about.
  return 'instance:administer'
}
