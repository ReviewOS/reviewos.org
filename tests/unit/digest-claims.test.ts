import { describe, expect, test } from 'bun:test'
import { liveClaim, windowOpen } from '../../app/Jobs/SendDigestJob'

/**
 * Two digest sweeps that overlap must not both send the same rows, and a sweep
 * that died must not hold its rows for ever.
 */
describe('a claim on a held row', () => {
  const now = Date.parse('2026-12-20T12:00:00Z')

  test('belongs to nobody when the row carries no claim', () => {
    expect(liveClaim({ metadata: null, updated_at: null }, now)).toBe(false)
    expect(liveClaim({ metadata: 'something else', updated_at: '2026-12-20T11:59:00Z' }, now)).toBe(false)
  })

  test('is live while its lease runs', () => {
    expect(liveClaim({ metadata: 'digest-claim:a', updated_at: '2026-12-20T11:55:00Z' }, now)).toBe(true)
  })

  test('lapses once the lease has run out, so a dead sweep does not strand rows', () => {
    expect(liveClaim({ metadata: 'digest-claim:a', updated_at: '2026-12-20T11:00:00Z' }, now)).toBe(false)
  })

  test('is treated as live when it carries no time, rather than taken over mid-send', () => {
    expect(liveClaim({ metadata: 'digest-claim:a', updated_at: null }, now)).toBe(true)
  })
})

/**
 * The window, answered from a schedule row already in hand. The sweep reads
 * every recipient's row in one query and asks this, instead of a query per
 * recipient.
 */
describe('whether a digest may go out now', () => {
  const now = Date.parse('2026-12-21T12:00:00Z') // a Monday, noon UTC

  test('is yes with no schedule at all', () => {
    expect(windowOpen(null, now)).toBe(true)
  })

  test('is no on do-not-disturb', () => {
    expect(windowOpen({ days: '', do_not_disturb_until: '2026-12-22T00:00:00Z', timezone: 'UTC' }, now)).toBe(false)
  })

  test('follows the working window', () => {
    const working = { days: '1,2,3,4,5', starts_at: 540, ends_at: 1080, timezone: 'UTC' }

    expect(windowOpen(working, now)).toBe(true)
    expect(windowOpen(working, Date.parse('2026-12-21T22:00:00Z'))).toBe(false)
  })
})
