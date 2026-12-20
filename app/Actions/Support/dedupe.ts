import { db } from '@stacksjs/database'

/**
 * Duplicate rows in the three tables that gained a unique index.
 *
 * `issue_labels (issue_id, label_id)`, `issue_assignees (issue_id, user_id)`
 * and `notification_subscriptions (user_id, subject_type, subject_id)` were
 * check-then-insert with no index behind them, so two saves racing could each
 * see no row and each write one. The unique index refuses to be created while
 * such a pair exists, so `buddy db:dedupe-pairs` removes them first: run it
 * before `buddy migrate` on an instance that predates the index.
 *
 * The row kept is the oldest, with one exception. For a subscription the copies
 * can disagree - one subscribed, one not - and an opt-out has to win: somebody
 * who unsubscribed and kept getting mail would read it as the button not
 * working, which is exactly what it would have been.
 */
export interface DedupeTarget {
  table: 'issue_labels' | 'issue_assignees' | 'notification_subscriptions'
  key: readonly string[]
  /** A row that should be kept over an older copy of the same key. */
  preferred?: (row: Record<string, unknown>) => boolean
}

export const DEDUPE_TARGETS: readonly DedupeTarget[] = [
  { table: 'issue_labels', key: ['issue_id', 'label_id'] },
  { table: 'issue_assignees', key: ['issue_id', 'user_id'] },
  {
    table: 'notification_subscriptions',
    key: ['user_id', 'subject_type', 'subject_id'],
    preferred: row => row.unsubscribed === true || Number(row.unsubscribed) === 1,
  },
]

/**
 * Which ids to delete so each key keeps exactly one row.
 *
 * Pure, and the whole of the policy. Rows must arrive oldest first.
 */
export function duplicateIds(
  rows: Iterable<Record<string, unknown>>,
  key: readonly string[],
  preferred?: (row: Record<string, unknown>) => boolean,
): number[] {
  const keepers = new Map<string, { id: number, preferred: boolean }>()
  const doomed: number[] = []

  for (const row of rows) {
    const id = Number(row.id)
    const identity = key.map(column => String(row[column])).join('\u0000')
    const isPreferred = preferred ? preferred(row) : false
    const kept = keepers.get(identity)

    if (!kept) {
      keepers.set(identity, { id, preferred: isPreferred })
      continue
    }

    if (isPreferred && !kept.preferred) {
      doomed.push(kept.id)
      keepers.set(identity, { id, preferred: true })
    }
    else {
      doomed.push(id)
    }
  }

  return doomed
}

const PAGE = 5000

/** Find, and unless `dryRun`, delete the duplicates in one table. */
export async function dedupeTable(target: DedupeTarget, dryRun = false): Promise<number> {
  const columns = ['id', ...target.key, ...(target.preferred ? ['unsubscribed'] : [])]
  const rows: Record<string, unknown>[] = []
  let after = 0

  // Keyset pages by id, so a large table is read in bounded pieces and in the
  // oldest-first order `duplicateIds` relies on.
  for (;;) {
    const page = await (db as any)
      .selectFrom(target.table)
      .select(columns)
      .where('id', '>', after)
      .orderBy('id', 'asc')
      .limit(PAGE)
      .execute() as Record<string, unknown>[]

    rows.push(...page)
    if (page.length < PAGE)
      break
    after = Number(page[page.length - 1]!.id)
  }

  const doomed = duplicateIds(rows, target.key, target.preferred)

  if (!dryRun) {
    for (let start = 0; start < doomed.length; start += 500) {
      await (db as any)
        .deleteFrom(target.table)
        .where('id', 'in', doomed.slice(start, start + 500))
        .execute()
    }
  }

  return doomed.length
}
