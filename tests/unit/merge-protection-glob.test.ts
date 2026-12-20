/**
 * The branch rules a merge reads, and whose verdicts count toward them.
 *
 * Two rules pinned here, both of which the merge button used to get wrong while
 * the push gate got them right:
 *
 * - **A glob covers a merge as it covers a push.** `release/*` used to protect
 *   pushes and do nothing at all against the merge button, because every merge
 *   path looked its rule up with `pattern = base_branch`.
 * - **Only somebody who could land the change casts a vote.** A reader's
 *   approval does not satisfy a rule, and a reader's objection does not block.
 */

import { describe, expect, it } from 'bun:test'
import { approvalsSatisfied } from '../../app/Actions/Pull/anchoring'
import { combineRules } from '../../app/Actions/Pull/branchProtection'
import { mergeBlockers } from '../../app/Actions/Pull/merge'

const rule = (over: Record<string, unknown> = {}) => ({
  pattern: 'main',
  required_approvals: 0,
  dismiss_stale_reviews: false,
  require_conversation_resolution: false,
  required_checks: '[]',
  allow_force_push: false,
  allow_deletion: false,
  require_linear_history: false,
  require_human_approval_for_agents: false,
  require_up_to_date: false,
  enforce_admins: true,
  push_restrictions: '',
  ...over,
})

describe('combineRules', () => {
  it('applies a glob rule to a branch it covers', () => {
    const folded = combineRules([rule({ pattern: 'release/*', required_approvals: 2 })], 'release/1.0')

    expect(folded?.required_approvals).toBe(2)
    expect(folded?.patterns).toEqual(['release/*'])
  })

  it('returns nothing when no rule covers the branch', () => {
    expect(combineRules([rule({ pattern: 'release/*' })], 'main')).toBeUndefined()
    // `*` stays inside one segment, as it does at the push gate.
    expect(combineRules([rule({ pattern: 'release/*' })], 'release/1.0/hotfix')).toBeUndefined()
  })

  it('takes the most restrictive answer when several rules match', () => {
    const folded = combineRules([
      rule({ pattern: '**', required_approvals: 1, required_checks: '["lint"]', enforce_admins: false }),
      rule({ pattern: 'release/*', required_approvals: 3, require_linear_history: 1, required_checks: '["test"]', enforce_admins: false }),
    ], 'release/2.0')

    expect(folded?.required_approvals).toBe(3)
    // MySQL hands booleans back as 1, and that has to read as on.
    expect(folded?.require_linear_history).toBe(true)
    expect(JSON.parse(folded!.required_checks).sort()).toEqual(['lint', 'test'])
    expect(folded?.enforce_admins).toBe(false)
  })

  it('binds admins when any matching rule does', () => {
    const folded = combineRules([
      rule({ pattern: '**', enforce_admins: false }),
      // Null is a row written before the column existed, which reads as bound.
      rule({ pattern: 'main', enforce_admins: null }),
    ], 'main')

    expect(folded?.enforce_admins).toBe(true)
  })

  it('keeps an unreadable checks column unreadable rather than dropping it', () => {
    const folded = combineRules([
      rule({ pattern: '**', required_checks: '["lint"]' }),
      rule({ pattern: 'main', required_checks: 'not json' }),
    ], 'main')

    expect(() => JSON.parse(folded!.required_checks)).toThrow()
  })

  it('requires a writer to satisfy every restriction in force', () => {
    const folded = combineRules([
      rule({ pattern: '**', push_restrictions: JSON.stringify({ users: ['ada', 'grace'], teams: [] }) }),
      rule({ pattern: 'main', push_restrictions: JSON.stringify({ users: ['ada'], teams: [] }) }),
    ], 'main')

    expect(folded?.restrictions.length).toBe(2)

    const candidate = { state: 'open' as const, draft: false, mergeable: true, stackParent: null }
    const rules = {
      requiredApprovals: 0,
      requireThreadsResolved: false,
      requireLinearHistory: false,
      allowedStrategies: ['merge', 'squash', 'rebase'] as any,
      requiredChecks: [],
      restrictedTo: folded!.restrictions,
      enforceAdmins: true,
    }
    const readiness = (handle: string) => ({
      approvals: 0,
      blockingReviews: 0,
      unresolvedThreads: 0,
      checks: { satisfied: true, missing: [], failing: [], pending: [] } as any,
      actor: { handle, teams: [], isAdmin: false } as any,
    })

    expect(mergeBlockers(candidate, rules, readiness('ada'), 'merge')).toEqual([])
    // On the broad list, not the narrow one: refused.
    expect(mergeBlockers(candidate, rules, readiness('grace'), 'merge').length).toBe(1)
  })
})

describe('approvalsSatisfied with reviewers who cannot land the change', () => {
  const head = 'b'.repeat(40)
  const review = (reviewerId: number, state: string, binding?: boolean) => ({ reviewerId, state, commitSha: head, binding })

  it('does not count an approval from a reader', () => {
    const result = approvalsSatisfied({
      reviews: [review(7, 'approved', false)],
      headSha: head,
      requiredApprovals: 1,
      dismissStaleReviews: false,
    })

    expect(result.approvals).toBe(0)
    expect(result.satisfied).toBe(false)
  })

  it('does not let a reader block the merge', () => {
    const result = approvalsSatisfied({
      reviews: [review(7, 'changes_requested', false), review(8, 'approved', true)],
      headSha: head,
      requiredApprovals: 1,
      dismissStaleReviews: false,
    })

    expect(result.blocking).toBe(0)
    expect(result.satisfied).toBe(true)
  })

  it('treats a review with no binding flag as binding', () => {
    const result = approvalsSatisfied({
      reviews: [review(9, 'approved')],
      headSha: head,
      requiredApprovals: 1,
      dismissStaleReviews: false,
    })

    expect(result.satisfied).toBe(true)
  })
})
