/**
 * Closing referenced issues after a merge, shared by the single merge and the
 * stack merge so a pull request that lands as part of a stack closes what its
 * description says it fixes, as it would have landing alone.
 */

import { db } from '@stacksjs/database'
import { closingTargets, withoutSelf } from '../Issue/closing'
import { recountOpenIssues } from '../Repo/counters'
import { updateWhereIn } from '../Support/rows'

/**
 * Close the issues a merged pull request said it would.
 *
 * Only issues that are open, and only issues: the numbering is shared with
 * pull requests, so `fixes #12` where 12 is a pull request would otherwise
 * close it as though it were a report.
 *
 * Failures here are not merge failures. The branch has already landed, and
 * answering the merge with an error because a follow-up write failed tells the
 * caller the wrong thing about the thing they asked for.
 */
export async function closeReferenced(
  body: string,
  scope: { owner: string, repository: string },
  repositoryId: number,
  selfNumber: number,
  actorId: number,
): Promise<number[]> {
  const targets = withoutSelf(closingTargets(body, scope), selfNumber)
  if (targets.length === 0)
    return []

  try {
    const open = await db
      .selectFrom('issues')
      .select(['id', 'number'])
      .where('repository_id', '=', repositoryId)
      .where('number', 'in', targets.map(target => target.number))
      .where('is_pull_request', '=', false)
      .where('state', '=', 'open')
      .execute()

    if (open.length === 0)
      return []

    // Through `updateWhereIn` for the chunking: a pull request can close as
    // many issues as its description names, and no call site should have to
    // remember a driver's parameter ceiling. See `app/Actions/Support/rows.ts`.
    await updateWhereIn('issues', 'id', open.map(row => Number(row.id)), {
      state: 'closed',
      state_reason: 'completed',
      closed_at: new Date().toISOString(),
      closed_by_id: actorId,
    })

    await recountOpenIssues(repositoryId)

    return open.map(row => Number(row.number))
  }
  catch {
    return []
  }
}
