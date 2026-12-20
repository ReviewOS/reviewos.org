/**
 * Which email addresses an account has proved it owns.
 *
 * A GPG key's user IDs are text its holder typed. `gpg --quick-gen-key
 * "CEO <ceo@corp.com>"` takes a second and needs nothing from corp.com, so the
 * addresses on a key say who the holder *claims* to be and nothing more. A
 * signature is matched to a commit's author by address, which made a key
 * claiming somebody else's address a way to show "Verified" on commits
 * written in their name.
 *
 * So an address on a key counts only when the account the key belongs to has
 * verified it, here: the primary address once `email_verified_at` is set, and
 * any secondary one in `user_emails` with a `verified_at`. Read when a key is
 * added and again whenever a signature is checked, so an address the account
 * later loses stops verifying commits without the key having to be removed.
 */

import { db } from '@stacksjs/database'
import { normalizeEmail } from '../Identity/emails'

/** Every verified address of each account, lowercased. */
export async function verifiedAddresses(userIds: readonly number[]): Promise<Map<number, Set<string>>> {
  const ids = [...new Set(userIds.filter(id => Number.isInteger(id) && id > 0))]
  const owned = new Map<number, Set<string>>(ids.map(id => [id, new Set<string>()]))

  if (ids.length === 0)
    return owned

  const [primary, secondary] = await Promise.all([
    db.selectFrom('users')
      .select(['id', 'email'])
      .where('id', 'in', ids)
      .whereNotNull('email_verified_at')
      .execute(),
    db.selectFrom('user_emails')
      .select(['user_id', 'email'])
      .where('user_id', 'in', ids)
      .whereNotNull('verified_at')
      .execute(),
  ])

  for (const row of primary)
    owned.get(Number(row.id))?.add(normalizeEmail(String(row.email ?? '')))

  for (const row of secondary)
    owned.get(Number(row.user_id))?.add(normalizeEmail(String(row.email ?? '')))

  return owned
}

/** The addresses on a key that its account has verified, in the key's order. */
export function ownedAddresses(keyEmails: readonly string[], verified: ReadonlySet<string> | undefined): string[] {
  if (!verified || verified.size === 0)
    return []

  return keyEmails.map(normalizeEmail).filter(email => email.length > 0 && verified.has(email))
}
