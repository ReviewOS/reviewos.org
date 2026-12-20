import { describe, expect, test } from 'bun:test'
import { DEDUPE_TARGETS, duplicateIds } from '../../app/Actions/Support/dedupe'

/**
 * Which copy of a duplicated pair `buddy db:dedupe-pairs` keeps.
 *
 * It runs once, before the migrations that make these tables unique, on data
 * nobody will look at closely - so the policy is held here rather than trusted.
 */
describe('choosing the duplicates to remove', () => {
  const labels = DEDUPE_TARGETS.find(target => target.table === 'issue_labels')!
  const subscriptions = DEDUPE_TARGETS.find(target => target.table === 'notification_subscriptions')!

  test('keeps the oldest copy of each pair', () => {
    const rows = [
      { id: 1, issue_id: 10, label_id: 5 },
      { id: 2, issue_id: 10, label_id: 6 },
      { id: 3, issue_id: 10, label_id: 5 },
      { id: 4, issue_id: 10, label_id: 5 },
    ]

    expect(duplicateIds(rows, labels.key, labels.preferred)).toEqual([3, 4])
  })

  test('leaves distinct pairs alone', () => {
    const rows = [
      { id: 1, issue_id: 10, label_id: 5 },
      { id: 2, issue_id: 11, label_id: 5 },
    ]

    expect(duplicateIds(rows, labels.key, labels.preferred)).toEqual([])
  })

  test('an opt-out wins over an older subscription', () => {
    const rows = [
      { id: 1, user_id: 7, subject_type: 'issue', subject_id: 3, unsubscribed: 0 },
      { id: 2, user_id: 7, subject_type: 'issue', subject_id: 3, unsubscribed: 1 },
      { id: 3, user_id: 7, subject_type: 'issue', subject_id: 3, unsubscribed: 0 },
    ]

    expect(duplicateIds(rows, subscriptions.key, subscriptions.preferred).sort()).toEqual([1, 3])
  })

  test('the subject type is part of the key', () => {
    const rows = [
      { id: 1, user_id: 7, subject_type: 'issue', subject_id: 3, unsubscribed: false },
      { id: 2, user_id: 7, subject_type: 'pull_request', subject_id: 3, unsubscribed: false },
    ]

    expect(duplicateIds(rows, subscriptions.key, subscriptions.preferred)).toEqual([])
  })

  test('each target names the columns of its unique index', () => {
    expect(DEDUPE_TARGETS.map(target => [target.table, [...target.key]])).toEqual([
      ['issue_labels', ['issue_id', 'label_id']],
      ['issue_assignees', ['issue_id', 'user_id']],
      ['notification_subscriptions', ['user_id', 'subject_type', 'subject_id']],
    ])
  })
})
