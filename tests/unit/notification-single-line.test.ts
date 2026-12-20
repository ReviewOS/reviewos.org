// A title with a line break in it, on its way into an email.
//
// The notification sentence becomes the `Subject:` header, and a CR or LF in a
// header ends it and starts another one - so an issue titled
// "Broken\r\nBcc: everybody@example.com" was a header injected into every email
// about it. Titles are stored as one line now, and every sentence is flattened
// again on the way out, because rows written before that can still carry one.

import { describe, expect, test } from 'bun:test'
import { singleLine } from '../../app/Actions/Support/singleLine'
import { describe as sentence } from '../../app/Notifications/definitions'

const base = {
  actorId: 1,
  actorHandle: 'chris',
  repositoryId: 1,
  owner: 'acme',
  repository: 'widgets',
  subjectType: 'issue' as const,
  subjectId: 1,
  number: 12,
}

describe('singleLine', () => {
  test('turns every line break and control character into one space', () => {
    expect(singleLine('a\r\nb\nc\rd\te\u0000f\u2028g\u0085h')).toBe('a b c d e f g h')
  })

  test('collapses runs and trims', () => {
    expect(singleLine('  one \n\n two  ')).toBe('one two')
  })

  test('leaves an ordinary title alone', () => {
    expect(singleLine('Fix the rounding in checkout')).toBe('Fix the rounding in checkout')
  })

  test('copes with nothing', () => {
    expect(singleLine(undefined)).toBe('')
    expect(singleLine(null)).toBe('')
  })
})

describe('the notification sentence', () => {
  test('is one line even when the title is not', () => {
    const notification = sentence('issue:opened', { ...base, title: 'Broken\r\nBcc: everybody@example.com' })

    expect(notification!.title).not.toMatch(/[\r\n]/)
    expect(notification!.title).toBe('chris opened acme/widgets#12: Broken Bcc: everybody@example.com')
  })

  test('and when a release name carries a break', () => {
    const notification = sentence('release:published', { ...base, subjectType: 'repository', detail: 'v1\nX-Spam: no' })

    expect(notification!.title).not.toMatch(/[\r\n]/)
  })
})

describe('the email and digest senders', () => {
  test('flatten the subject they send, whatever the row says', async () => {
    // Rows written before titles were kept to one line reach these directly,
    // not through the sentence above.
    const single = await Bun.file(new URL('../../app/Jobs/SendNotificationJob.ts', import.meta.url)).text()
    const digest = await Bun.file(new URL('../../app/Jobs/SendDigestJob.ts', import.meta.url)).text()

    expect(single).toContain('const title = singleLine(payload.title)')
    expect(single).toContain('subject: title,')
    expect(digest).toContain('singleLine(titles[0])')
  })
})
