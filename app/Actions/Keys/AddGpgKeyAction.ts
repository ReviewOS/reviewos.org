import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { auditEvent } from '../../Audit/events'
import { auditFrom } from '../Git/audit'
import { currentUser } from '../Identity/lookup'
import { ownedAddresses, verifiedAddresses } from './addresses'
import { readGpgKey } from './gpg'
import { refuse, succeed } from '../Support/forge'
import { refuseAccessToken } from '../Tokens/guard'

/**
 * Register a GPG public key, so signed commits can be verified as this account's.
 *
 * The fingerprint is unique across every account, for the same reason an SSH
 * key's is: a key identifies whoever holds the private half, so the same key on
 * two accounts would make a signature's author ambiguous.
 *
 * The addresses stored are the ones the key carries **and** the account has
 * verified - the intersection, never either half alone. The key's own list is
 * what the verification matches a commit's author against, and taking the
 * account's email instead would verify commits the key never claimed; but a
 * key's user IDs are text its holder typed, and taking them on their word let
 * anybody register a key claiming `ceo@corp.com` and show "Verified" on
 * commits written in that name. See `./addresses.ts`.
 */
export default new Action({
  name: 'AddGpgKey',
  description: 'Register a GPG public key for the caller',
  method: 'POST',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    key: { rule: schema.string() },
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

    const parsed = await readGpgKey(String(request.get('key') ?? ''))
    if (!parsed.ok)
      return refuse(request, parsed.message, 422)

    // Only the addresses this account has proved it owns. A key with none of
    // them would verify nothing, so it is refused with the reason rather than
    // stored as a key that silently never matches.
    const verified = await verifiedAddresses([user.id])
    const emails = ownedAddresses(parsed.emails, verified.get(user.id))

    if (emails.length === 0) {
      return refuse(
        request,
        `None of the addresses on that key (${parsed.emails.join(', ')}) is a verified address on your account. Add and verify one of them, then add the key again.`,
        422,
      )
    }

    const clash = await db
      .selectFrom('gpg_keys')
      .select(['id', 'user_id'])
      .where('key_id', '=', parsed.fingerprint)
      .executeTakeFirst()

    if (clash) {
      return refuse(request, Number(clash.user_id) === user.id ? 'You have already added this key.' : 'That key is already registered to another account.', 409)
    }

    const created = await db
      .insertInto('gpg_keys')
      .values({
        user_id: user.id,
        // The full fingerprint, not the short id: `sameKey` matches by suffix,
        // so the longer form is the one that cannot collide.
        key_id: parsed.fingerprint,
        public_key: String(request.get('key') ?? '').trim(),
        emails: JSON.stringify(emails),
        expires_at: parsed.expiresAt,
      })
      .returning(['id'])
      .executeTakeFirst()

    // A GPG key cannot push, so this is not quite the credential an SSH key is.
    // It is still an identity claim: it decides which commits this account is
    // shown as having signed, and a key added quietly is signatures verified
    // quietly.
    await auditEvent('key:added', {
      subject: { type: 'gpg_key', id: Number(created?.id) },
      actorId: user.id,
      ...await auditFrom(request),
      detail: { kind: 'gpg', fingerprint: parsed.fingerprint, emails },
    })

    return succeed(request, {
      id: Number(created?.id),
      keyId: parsed.keyId,
      emails,
      expiresAt: parsed.expiresAt,
    }, 'GPG key added', { status: 201 })
  },
})
