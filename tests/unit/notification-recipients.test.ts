/**
 * Who hears about an event, before access is checked.
 *
 * `combineRecipients` is the pure half of `recipientsFor`: subscriptions,
 * watches, and the people addressed directly, reduced to one reason each. The
 * read check that follows it needs a database and is exercised in
 * `tests/e2e/notifications.test.ts`.
 */

import type { RecipientFacts } from '../../app/Notifications/recipients'
import { describe, expect, test } from 'bun:test'
import { reasonsFor } from '../../app/Notifications/definitions'
import { combineRecipients, MENTION_LIMIT } from '../../app/Notifications/recipients'

const ACTOR = 1

function facts(overrides: Partial<RecipientFacts> = {}): RecipientFacts {
  return {
    allowed: reasonsFor('pr:opened'),
    actorId: ACTOR,
    subscribed: [],
    unsubscribed: new Set(),
    watchingAll: [],
    ignoring: new Set(),
    ...overrides,
  }
}

function asObject(map: Map<number, string>): Record<number, string> {
  return Object.fromEntries(map)
}

describe('watches', () => {
  test('a watcher at `all` hears a pull request open', () => {
    expect(asObject(combineRecipients(facts({ watchingAll: [7] })))).toEqual({ 7: 'watching' })
  })

  test('but not every comment on it', () => {
    const heard = combineRecipients(facts({ allowed: reasonsFor('comment:created'), watchingAll: [7] }))

    expect(heard.size).toBe(0)
  })

  test('an `ignore` watch silences a subscription and a mention', () => {
    const heard = combineRecipients(facts({
      subscribed: [{ userId: 7, reason: 'author' }],
      mentioned: [7],
      ignoring: new Set([7]),
    }))

    expect(heard.size).toBe(0)
  })

  test('but not a review request or an assignment addressed to them', () => {
    const heard = combineRecipients(facts({
      allowed: reasonsFor('review:requested'),
      reviewRequested: [7],
      assigned: [8],
      ignoring: new Set([7, 8]),
    }))

    expect(asObject(heard)).toEqual({ 7: 'review_requested', 8: 'assigned' })
  })
})

describe('mentions', () => {
  test('are recorded as mentions, not as review requests', () => {
    const heard = combineRecipients(facts({ allowed: reasonsFor('comment:created'), mentioned: [5] }))

    expect(asObject(heard)).toEqual({ 5: 'mentioned' })
  })

  test('do not override an explicit unsubscribe', () => {
    const heard = combineRecipients(facts({
      allowed: reasonsFor('comment:created'),
      mentioned: [5],
      unsubscribed: new Set([5]),
    }))

    expect(heard.size).toBe(0)
  })

  test('are capped per comment', () => {
    const many = Array.from({ length: MENTION_LIMIT + 25 }, (_, i) => i + 100)
    const heard = combineRecipients(facts({ allowed: reasonsFor('comment:created'), mentioned: many }))

    expect(heard.size).toBe(MENTION_LIMIT)
  })
})

describe('reasons', () => {
  test('the strongest reason wins when somebody has several', () => {
    const heard = combineRecipients(facts({
      allowed: reasonsFor('comment:created'),
      subscribed: [{ userId: 5, reason: 'participating' }],
      mentioned: [5],
    }))

    expect(asObject(heard)).toEqual({ 5: 'mentioned' })
  })

  test('the actor is never a recipient, however they are addressed', () => {
    const heard = combineRecipients(facts({
      subscribed: [{ userId: ACTOR, reason: 'author' }],
      watchingAll: [ACTOR],
      mentioned: [ACTOR],
      assigned: [ACTOR],
      reviewRequested: [ACTOR],
    }))

    expect(heard.size).toBe(0)
  })

  /** "asked you to review" is a sentence for the reviewer, not the thread. */
  test('a review request is not broadcast to the thread', () => {
    const heard = combineRecipients(facts({
      allowed: reasonsFor('review:requested'),
      watchingAll: [9],
      reviewRequested: [7],
    }))

    expect(asObject(heard)).toEqual({ 7: 'review_requested' })
  })
})
