/**
 * The pure halves of the view audit's fixes: how a duration reads, how a list
 * link carries its narrowing, and how a form's message is signed for the page.
 */

import { describe, expect, it } from 'bun:test'
import { filterHref, pageHref } from '../../app/Actions/Browse/lists'
import { messageCookie, shownMessages } from '../../app/Actions/Support/flash'
import { formatDuration } from '../../resources/functions/duration'

describe('formatDuration', () => {
  it('floors every unit and carries the remainder', () => {
    // Rounding the minutes made ninety seconds "2m 30s".
    expect(formatDuration(90_000)).toBe('1m 30s')
    // Rounding the remainder made 119.6 seconds "1m 60s".
    expect(formatDuration(119_600)).toBe('1m 59s')
    expect(formatDuration(3_599_999)).toBe('59m 59s')
    expect(formatDuration(3_600_000)).toBe('1h 0m')
    expect(formatDuration(5_399_000)).toBe('1h 29m')
    expect(formatDuration(86_400_000 + 3_600_000 * 5.9)).toBe('1d 5h')
  })

  it('keeps short durations short, and never rounds up into the next unit', () => {
    expect(formatDuration(0)).toBe('0ms')
    expect(formatDuration(999.7)).toBe('999ms')
    expect(formatDuration(1_500)).toBe('1.5s')
    expect(formatDuration(59_960)).toBe('59.9s')
  })

  it('reads nothing measurable as a dash', () => {
    expect(formatDuration(null)).toBe('-')
    expect(formatDuration(Number.NaN)).toBe('-')
    expect(formatDuration(-5)).toBe('-')
  })
})

describe('list links carry their narrowing', () => {
  it('keeps a label and a milestone across the state tabs and the pager, encoded', () => {
    expect(filterHref('/a/b/issues', 'closed', { label: 'c++' })).toBe('/a/b/issues?state=closed&label=c%2B%2B')
    expect(pageHref('/a/b/issues', 'open', 2, { label: 'good first issue', milestone: 7 }))
      .toBe('/a/b/issues?label=good+first+issue&milestone=7&page=2')
  })

  it('reads as it always did without one', () => {
    expect(filterHref('/a/b/pulls', 'open')).toBe('/a/b/pulls')
    expect(pageHref('/a/b/pulls', 'closed', 3)).toBe('/a/b/pulls?state=closed&page=3')
  })
})

describe('form messages', () => {
  const request = { url: 'http://reviewos.test/api/x', headers: new Headers() }

  /** The cookie jar a browser would send back, from a `Set-Cookie` line. */
  function jar(setCookie: string | null): Record<string, string> {
    const pair = String(setCookie ?? '').split(';')[0] ?? ''
    const at = pair.indexOf('=')
    return at === -1 ? {} : { [pair.slice(0, at)]: pair.slice(at + 1) }
  }

  it('shows a signed message on the page it was sent to', () => {
    const cookie = messageCookie(request, '/acme/api/settings?form_error=x', { formError: 'That name is taken' })
    expect(cookie).not.toBeNull()
    expect(shownMessages(jar(cookie), '/acme/api/settings')).toEqual({ formError: 'That name is taken', notice: '' })
  })

  it('shows nothing on another page, from a forged cookie, or with no cookie at all', () => {
    const cookie = messageCookie(request, '/acme/api/settings', { notice: 'Saved' })
    expect(shownMessages(jar(cookie), '/somewhere/else')).toEqual({ formError: '', notice: '' })

    const forged = { ...jar(cookie) }
    const name = Object.keys(forged)[0]!
    forged[name] = `${forged[name]!.split('.')[0]}.forged`
    expect(shownMessages(forged, '/acme/api/settings')).toEqual({ formError: '', notice: '' })

    expect(shownMessages({}, '/acme/api/settings')).toEqual({ formError: '', notice: '' })
  })
})
