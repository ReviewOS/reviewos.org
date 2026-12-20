import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { auditEvent } from '../../Audit/events'
import { auditFrom } from '../Git/audit'
import { currentUser } from '../Identity/lookup'
import { fingerprintOf, parseSshPublicKey } from './ssh'
import { refuse, succeed } from '../Support/forge'
import { refuseAccessToken } from '../Tokens/guard'

/**
 * Register a public key for pushing.
 *
 * The fingerprint is unique across every account, so a key already registered
 * elsewhere is refused rather than silently attached to a second identity:
 * whoever holds the private half would otherwise be able to push as either.
 */
export default new Action({
  name: 'AddSshKey',
  description: 'Register an SSH public key for the caller',
  method: 'POST',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    key: { rule: schema.string() },
    title: { rule: schema.string() },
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

    const raw = String(request.get('key') ?? '')
    const parsed = parseSshPublicKey(raw)
    if (!parsed.ok)
      return refuse(request, parsed.message, 422)

    const fingerprint = await fingerprintOf(parsed.body)

    const clash = await db
      .selectFrom('ssh_keys')
      .select(['id', 'user_id'])
      .where('fingerprint', '=', fingerprint)
      .executeTakeFirst()

    if (clash) {
      return refuse(request, Number(clash.user_id) === user.id ? 'You have already added this key.' : 'That key is already registered to another account.', 409)
    }

    /*
     * And not a deploy key either.
     *
     * `readDeployKey` refuses a key an account already holds, and nothing here
     * refused the other direction. It mattered more than it looks, because the
     * SSH transport resolves an account key *before* a deploy key: registering
     * a repository's deploy public key - which is a public key, and is pasted
     * into CI settings and READMEs - made every connection that machine opened
     * arrive as this account instead. Its pushes ran with the account's
     * permissions and were attributed to it, and the deploy key stopped
     * working as itself. One fingerprint, one identity, in both directions.
     */
    const deploy = await db
      .selectFrom('deploy_keys')
      .select(['id'])
      .where('fingerprint', '=', fingerprint)
      .executeTakeFirst()

    if (deploy)
      return refuse(request, 'That key is already in use as a deploy key. Generate a key of your own for this account: ssh-keygen -t ed25519', 409)

    const title = String(request.get('title') ?? '').trim() || parsed.comment || 'SSH key'

    const created = await db
      .insertInto('ssh_keys')
      .values({
        user_id: user.id,
        title,
        key_type: parsed.type,
        public_key: `${parsed.type} ${parsed.body}`,
        fingerprint,
      })
      .returning(['id'])
      .executeTakeFirst()

    /*
     * A key is a credential that can push, and it is the one credential with no
     * expiry, no login notification and no session list. The fingerprint is
     * public by design - it is on the settings page and in every log line the
     * ssh daemon writes - so recording it is what lets somebody match "this key
     * pushed that" to "this key was added then, by this account".
     */
    await auditEvent('key:added', {
      subject: { type: 'ssh_key', id: Number(created?.id) },
      actorId: user.id,
      ...await auditFrom(request),
      detail: { kind: 'ssh', title, fingerprint, key_type: parsed.type },
    })

    return succeed(request, { id: Number(created?.id), title, fingerprint }, 'SSH key added', { status: 201 })
  },
})
