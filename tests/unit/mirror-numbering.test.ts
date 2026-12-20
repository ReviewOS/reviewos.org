import { describe, expect, test } from 'bun:test'
import { highestNumber, planMirrored } from '../../app/Jobs/MirrorMetadataSyncJob'

/**
 * Issues and pull requests share one number space, and a mirror sync has to
 * respect it in both tables.
 *
 * The old plan looked only in the table it was writing, so an upstream issue
 * beside a local pull request of the same number became a second `#501`, and
 * an `issues` row standing in for a pull request made the insert hit the
 * unique index on every sync after.
 */
describe('planning a mirror sync by number', () => {
  const none = { issues: new Map(), pulls: new Map() }

  test('creates what is not here and updates what is', () => {
    const numbers = { issues: new Map([[2, { id: 20, isPullRequest: false }]]), pulls: new Map([[3, { id: 30 }]]) }

    const issues = planMirrored('issue', [{ number: 1 }, { number: 2 }], numbers)
    expect(issues.create.map(item => item.number)).toEqual([1])
    expect(issues.update).toEqual([{ id: 20, incoming: { number: 2 } }])
    expect(issues.conflicts).toEqual([])

    const pulls = planMirrored('pull', [{ number: 3 }, { number: 4 }], numbers)
    expect(pulls.create.map(item => item.number)).toEqual([4])
    expect(pulls.update).toEqual([{ id: 30, incoming: { number: 3 } }])
  })

  test('an upstream issue on a local pull request number is a conflict, not a second row', () => {
    const numbers = { issues: new Map(), pulls: new Map([[501, { id: 9 }]]) }
    const plan = planMirrored('issue', [{ number: 501 }], numbers)

    expect(plan.create).toEqual([])
    expect(plan.update).toEqual([])
    expect(plan.conflicts).toEqual([501])
  })

  test('an issues row standing for a pull request is not overwritten or collided with', () => {
    const numbers = { issues: new Map([[7, { id: 70, isPullRequest: true }]]), pulls: new Map() }

    expect(planMirrored('issue', [{ number: 7 }], numbers).conflicts).toEqual([7])
    // A pull request may sit beside its own issue row; that is not a conflict.
    expect(planMirrored('pull', [{ number: 7 }], numbers).create.map(item => item.number)).toEqual([7])
  })

  test('an upstream pull request on a local issue number is a conflict', () => {
    const numbers = { issues: new Map([[12, { id: 1, isPullRequest: false }]]), pulls: new Map() }

    expect(planMirrored('pull', [{ number: 12 }], numbers).conflicts).toEqual([12])
  })

  test('an empty database creates everything', () => {
    expect(planMirrored('issue', [{ number: 1 }, { number: 2 }], none).create).toHaveLength(2)
  })
})

describe('the counter a sync advances to', () => {
  test('is the highest number upstream used', () => {
    expect(highestNumber([{ number: 3 }, { number: 501 }, { number: 12 }])).toBe(501)
  })

  test('is zero for nothing, so nothing moves', () => {
    expect(highestNumber([])).toBe(0)
  })
})
