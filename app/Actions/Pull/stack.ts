/**
 * Stack rules, for server-side callers.
 *
 * The logic itself lives in `resources/functions/stack.ts` because a view has
 * to reach it, and stx strips a composable's imports before evaluating it: an
 * export whose value comes from an import is left undefined, with no error. A
 * module that imports nothing cannot be broken that way, so the rules live
 * there and the actions import them from here.
 */

export * from '../../../resources/functions/stack'

export const STACK_PR_COLUMNS = [
  'id',
  'number',
  'title',
  'state',
  'head_branch',
  'base_branch',
  'stack_parent_id',
  'draft',
  'updated_at',
] as const

/**
 * Load only the pull requests connected to `startRow` via `stack_parent_id`
 * (ancestors walking up by PK + descendants walking down via
 * `pull_requests_stack_index`), avoiding a full repository PR scan on every
 * pull-request page load.
 */
export async function loadStackRows(
  database: any,
  repositoryId: number,
  startRow: Record<string, any>,
  maxDepth: number = 64,
): Promise<Record<string, any>[]> {
  const startId = Number(startRow.id)
  const rows: Record<string, any>[] = [startRow]
  const seen = new Set<number>([startId])

  // Walk up to the stack root by primary key (0 queries when not stacked).
  let parentId = startRow.stack_parent_id ? Number(startRow.stack_parent_id) : null
  for (let depth = 0; depth < maxDepth && parentId !== null && !seen.has(parentId); depth++) {
    const parent = await database
      .selectFrom('pull_requests')
      .select(STACK_PR_COLUMNS)
      .where('repository_id', '=', repositoryId)
      .where('id', '=', parentId)
      .executeTakeFirst()

    if (!parent)
      break

    const id = Number(parent.id)
    if (seen.has(id))
      break

    seen.add(id)
    rows.push(parent)
    parentId = parent.stack_parent_id ? Number(parent.stack_parent_id) : null
  }

  // Walk down to descendants using the indexed `stack_parent_id` column.
  let frontier: number[] = [startId]
  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
    const children = await database
      .selectFrom('pull_requests')
      .select(STACK_PR_COLUMNS)
      .where('repository_id', '=', repositoryId)
      .where('stack_parent_id', 'in', frontier)
      .execute()

    const nextFrontier: number[] = []
    for (const child of children) {
      const id = Number(child.id)
      if (seen.has(id))
        continue
      seen.add(id)
      rows.push(child)
      nextFrontier.push(id)
    }
    frontier = nextFrontier
  }

  return rows
}
