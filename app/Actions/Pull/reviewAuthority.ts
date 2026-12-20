/**
 * Which reviewers' verdicts a branch rule counts.
 *
 * `pull:review` is a read-level ability, deliberately: anybody who can read a
 * public repository may say what they think of a change. But "approved" on a
 * protected branch is a different claim - that somebody trusted to land code
 * here looked at this - and counting every reader's approval meant a stranger,
 * or a sock account, could satisfy `required_approvals: 1` on any public
 * repository. The other direction was as bad: one stranger's "changes
 * requested" blocked a merge until somebody with write access dismissed it.
 *
 * So a verdict binds the rule only from somebody who could merge it themselves,
 * which is what the other forges count too. Everyone else's review stays on the
 * page as a review; it just does not move the gate.
 */

import { canOnRepository } from '../../Permissions'
import { permissionOn } from '../Git/access'

export async function reviewersWithAuthority(
  repository: { id: number, visibility: any, owner_type: string, owner_id: number },
  reviewerIds: readonly number[],
): Promise<Set<number>> {
  const wanted = [...new Set(reviewerIds.filter(id => Number.isInteger(id) && id > 0))]
  const binding = new Set<number>()

  // One lookup per distinct reviewer, not per review. A pull request has a
  // handful of reviewers, and the resolver is the one every other access check
  // uses, so a rule changed there is changed here.
  for (const id of wanted) {
    try {
      const grants = await permissionOn(repository as any, id)
      const allowed = canOnRepository({
        userId: id,
        visibility: repository.visibility,
        ownerUserId: repository.owner_type === 'user' ? Number(repository.owner_id) : null,
        ...grants,
      }, 'pull:merge')

      if (allowed)
        binding.add(id)
    }
    catch {
      // An unanswerable lookup does not count. Treating it as authority would
      // turn a database hiccup into an approval.
    }
  }

  return binding
}
