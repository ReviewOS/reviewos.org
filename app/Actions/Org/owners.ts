/**
 * How many accepted owners an organization has, read inside a transaction.
 *
 * `organizationOwnerCount` asks the pool, which is a different connection from
 * the transaction holding the lock on the organization - so a count taken
 * through it does not see, or wait for, the other side of the race the lock is
 * there to settle. This is the same count, asked of the transaction.
 */
export async function ownersWithin(tx: any, organizationId: number): Promise<number> {
  const rows: any[] = await tx
    .selectFrom('org_members')
    .select(['id'])
    .where('organization_id', '=', organizationId)
    .where('role', '=', 'owner')
    .whereNotNull('joined_at')
    .execute()

  return rows.length
}
