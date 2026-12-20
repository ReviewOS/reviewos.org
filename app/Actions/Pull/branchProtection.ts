/**
 * The branch rules that bind a merge, read the way the push gate reads them.
 *
 * Every merge path used to look its rule up with `pattern = base_branch`, which
 * is a string comparison. The push gate (`Git/protection.ts`) has always
 * understood globs and taken the most restrictive of every matching rule, so a
 * rule written as `release/*` protected the branch against pushes and did
 * nothing at all against the merge button: no approvals, no checks, no push
 * restrictions, because the merge writes the ref itself and no hook runs. Two
 * doors onto one branch have to read one rule.
 *
 * So this loads every rule on the repository, keeps the ones whose pattern
 * covers the branch with the same `rulesFor` the push gate uses, and folds them
 * into a single row in the shape callers already read, most restrictive wins:
 *
 * - counts take the maximum,
 * - requirements are on if any rule turns them on,
 * - required checks are the union,
 * - `enforce_admins` binds unless every rule grants the exemption, which is
 *   the reading `allowsUpdate` gives it,
 * - push restrictions are all kept, and a writer has to satisfy every one.
 */

import type { BranchRule } from '../Git/protection'
import type { PushRestrictions } from '../Repo/branchRules'
import { rulesFor } from '../Git/protection'
import { parseRestrictions } from '../Repo/branchRules'
import { isNotFalse, isTrue } from '../Support/sql'

export interface EffectiveProtection {
  /** The patterns that matched, for messages and the audit trail. */
  patterns: string[]
  required_approvals: number
  dismiss_stale_reviews: boolean
  require_conversation_resolution: boolean
  require_linear_history: boolean
  require_human_approval_for_agents: boolean
  require_up_to_date: boolean
  enforce_admins: boolean
  /**
   * A JSON array of check names, as the column stores it - or, when any
   * matching rule's column is unreadable, that rule's raw value, so a caller's
   * existing "unreadable means unsatisfiable" handling still fires rather than
   * the union quietly dropping the broken rule's requirements.
   */
  required_checks: string
  /** Every restriction in force. Empty when nobody is restricted. */
  restrictions: PushRestrictions[]
}

/** Fold the rules that cover a branch into one, most restrictive wins. */
export function combineRules(rules: readonly any[], branch: string): EffectiveProtection | undefined {
  const matching = rulesFor(rules as BranchRule[], branch) as any[]
  if (matching.length === 0)
    return undefined

  const checks = new Set<string>()
  let unreadable: string | null = null

  for (const rule of matching) {
    try {
      const parsed = JSON.parse(String(rule.required_checks ?? '[]') || '[]')
      if (Array.isArray(parsed)) {
        for (const name of parsed)
          checks.add(String(name))
      }
      else {
        unreadable ??= String(rule.required_checks)
      }
    }
    catch {
      unreadable ??= String(rule.required_checks)
    }
  }

  return {
    patterns: matching.map(rule => String(rule.pattern)),
    required_approvals: Math.max(0, ...matching.map(rule => Number(rule.required_approvals ?? 0) || 0)),
    dismiss_stale_reviews: matching.some(rule => isTrue(rule.dismiss_stale_reviews)),
    require_conversation_resolution: matching.some(rule => isTrue(rule.require_conversation_resolution)),
    require_linear_history: matching.some(rule => isTrue(rule.require_linear_history)),
    require_human_approval_for_agents: matching.some(rule => isTrue(rule.require_human_approval_for_agents)),
    require_up_to_date: matching.some(rule => isTrue(rule.require_up_to_date)),
    // Absent reads as bound on each rule, and one bound rule binds the branch.
    enforce_admins: matching.some(rule => isNotFalse(rule.enforce_admins)),
    required_checks: unreadable ?? JSON.stringify([...checks]),
    restrictions: matching
      .map(rule => parseRestrictions(rule.push_restrictions))
      .filter((one): one is PushRestrictions => one !== null),
  }
}

/** The effective protection on one branch of one repository, or undefined. */
export async function protectionFor(repositoryId: number, branch: string): Promise<EffectiveProtection | undefined> {
  if (!repositoryId || !branch)
    return undefined

  const rules = await db
    .selectFrom('protected_branches')
    .selectAll()
    .where('repository_id', '=', repositoryId)
    .execute()

  return combineRules(rules as any[], branch)
}
