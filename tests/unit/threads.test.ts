// Where a review thread goes, and what it looks like when it gets there.
//
// The placement rule is the part that matters: a thread on the right matches
// the new line number and one on the left matches the old, and matching both at
// once prints a comment about a deleted line under the line that replaced it,
// which makes it say the opposite of what its author meant.

import { describe, expect, test } from 'bun:test'
import { parseDiff } from '../../app/Actions/Pull/diff'
import { anchorThreads, anchorThreadsToFile, type StoredThread } from '../../app/Actions/Pull/loadThreads'
import { renderDiffRows } from '../../app/Actions/Pull/rows'
import {
  renderThread,
  renderThreads,
  type ReviewThreadView,
  threadSlotFor,
  threadsForLine,
} from '../../app/Actions/Pull/threads'

const diff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,3 +1,4 @@
 const a = 1
-const b = 2
+const b = 3
+const c = 4
 const d = 5
`

function thread(overrides: Partial<ReviewThreadView> = {}): ReviewThreadView {
  return {
    id: 1,
    path: 'a.ts',
    line: 2,
    side: 'right',
    resolved: false,
    outdated: false,
    comments: [{ id: 1, authorHandle: 'anna', bodyHtml: '<p>Why?</p>', createdAt: '2026-08-05' }],
    ...overrides,
  }
}

function stored(overrides: Partial<StoredThread> = {}): StoredThread {
  return {
    id: 1,
    path: 'a.ts',
    line: 2,
    originalLine: 2,
    side: 'right',
    resolved: false,
    comments: [{ id: 1, authorHandle: 'anna', bodyHtml: '<p>Why?</p>', createdAt: '2026-08-05' }],
    ...overrides,
  }
}

describe('threadsForLine', () => {
  test('a right-side thread matches the new line number', () => {
    const threads = [thread({ side: 'right', line: 2 })]

    expect(threadsForLine(threads, 'a.ts', { oldLine: 9, newLine: 2 })).toHaveLength(1)
    expect(threadsForLine(threads, 'a.ts', { oldLine: 2, newLine: 9 })).toHaveLength(0)
  })

  test('a left-side thread matches the old line number', () => {
    const threads = [thread({ side: 'left', line: 2 })]

    expect(threadsForLine(threads, 'a.ts', { oldLine: 2, newLine: 9 })).toHaveLength(1)
    expect(threadsForLine(threads, 'a.ts', { oldLine: 9, newLine: 2 })).toHaveLength(0)
  })

  test('a thread on another file never appears on this one', () => {
    expect(threadsForLine([thread({ path: 'b.ts' })], 'a.ts', { oldLine: 2, newLine: 2 })).toHaveLength(0)
  })

  test('a thread with nowhere to go is placed nowhere rather than everywhere', () => {
    expect(threadsForLine([thread({ line: null })], 'a.ts', { oldLine: 2, newLine: 2 })).toHaveLength(0)
  })
})

describe('renderThread', () => {
  test('the reply form names the pull request its buttons act on', () => {
    const html = renderThread(thread(), { owner: 'acme', repository: 'widgets', number: 12 })

    // Without these the endpoints cannot find the repository to authorize
    // against, and both buttons answered 404.
    expect(html).toContain('name="owner" value="acme"')
    expect(html).toContain('name="repo" value="widgets"')
    expect(html).toContain('name="number" value="12"')
  })

  test('the toggle sends a value the endpoint reads as a flag', () => {
    expect(renderThread(thread({ resolved: true }))).toContain('value="false"')
    expect(renderThread(thread({ resolved: false }))).toContain('value="true"')
  })

  test('carries the conversation and where it is anchored', () => {
    const html = renderThread(thread())

    expect(html).toContain('anna')
    expect(html).toContain('<p>Why?</p>')
    expect(html).toContain('a.ts:2')
  })

  test('an outdated thread says so rather than being dropped', () => {
    const html = renderThread(thread({ outdated: true }))

    expect(html).toContain('Outdated')
  })

  test('a resolved thread is marked and offers to be unresolved', () => {
    const html = renderThread(thread({ resolved: true }))

    expect(html).toContain('is-resolved')
    expect(html).toContain('Resolved')
    expect(html).toContain('>Unresolve<')
  })

  test('an unresolved thread offers to be resolved', () => {
    expect(renderThread(thread())).toContain('>Resolve<')
  })

  test('the reply form works without any JavaScript', () => {
    const html = renderThread(thread())

    expect(html).toContain('method="post"')
    expect(html).toContain('action="/api/repos/pulls/comments"')
    expect(html).toContain('formaction="/api/repos/pulls/threads"')
  })

  test('a hostile author handle cannot write markup into the page', () => {
    const html = renderThread(thread({
      comments: [{ id: 1, authorHandle: '<img src=x onerror=alert(1)>', bodyHtml: '<p>hi</p>', createdAt: '' }],
    }))

    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;img src=x')
  })

  test('the body is not escaped, because it is already rendered markdown', () => {
    expect(renderThread(thread())).toContain('<p>Why?</p>')
  })

  test('several threads on one line render in order', () => {
    const html = renderThreads([thread({ id: 1 }), thread({ id: 2 })])

    expect(html.indexOf('reply-1')).toBeLessThan(html.indexOf('reply-2'))
  })
})

describe('threadSlotFor', () => {
  test('places a thread under the line it is about', () => {
    const html = renderDiffRows(parseDiff(diff)[0]!, {
      threadsAt: threadSlotFor([thread({ side: 'right', line: 2 })], 'a.ts'),
    })

    const threadIndex = html.indexOf('thread-row')
    const lineIndex = html.indexOf('const b = 3')

    expect(threadIndex).toBeGreaterThan(lineIndex)
  })

  test('a file with no threads costs nothing and renders no rows', () => {
    const html = renderDiffRows(parseDiff(diff)[0]!, {
      threadsAt: threadSlotFor([thread({ path: 'elsewhere.ts' })], 'a.ts'),
    })

    expect(html).not.toContain('thread-row')
  })

  test('the split layout places it too', () => {
    const html = renderDiffRows(parseDiff(diff)[0]!, {
      layout: 'split',
      threadsAt: threadSlotFor([thread({ side: 'right', line: 2 })], 'a.ts'),
    })

    expect(html).toContain('thread-row')
  })
})

describe('anchorThreads', () => {
  const files = parseDiff(diff)

  test('a thread on an untouched line keeps its place', () => {
    const [placed] = anchorThreads([stored({ line: 1, side: 'right' })], files)

    expect(placed).toMatchObject({ outdated: false, path: 'a.ts' })
  })

  /**
   * A comment on a line the author removed is not outdated. The removed line is
   * *shown* in this diff, on the left, which is exactly where the comment about
   * it belongs - "why did you delete this" is one of the most ordinary things a
   * reviewer says.
   *
   * This test used to assert the opposite, because anchoring mapped the line
   * through the diff as though it were an old-side position being carried
   * forward. See the note on `placeThread`.
   */
  test('a thread on a line the author removed sits on that line, on the left', () => {
    // Line 2 on the left was `const b = 2`, which this diff removes.
    const [placed] = anchorThreads([stored({ line: 2, side: 'left', originalLine: 2 })], files)

    expect(placed!.outdated).toBe(false)
    expect(placed!.line).toBe(2)
  })

  /**
   * The case that was wrong for every review ever left on this product, and the
   * reason none of the tests above caught it: they all use context lines or the
   * left side. Commenting on the code being *proposed* is the most ordinary
   * thing a reviewer does, and it was reported outdated the moment it happened.
   */
  test('a thread on an added line is current, not a relic', () => {
    const added = parseDiff(`diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,2 +1,2 @@
 const a = 1
-const b = 2
+const b = 3
`)
    const [placed] = anchorThreads([stored({ path: 'a.ts', line: 2, side: 'right', originalLine: 2 })], added)

    expect(placed!.outdated).toBe(false)
    expect(placed!.line).toBe(2)
  })

  test('a thread on a file this diff deletes has nowhere to go and says so', () => {
    const deleted = parseDiff(`diff --git a/a.ts b/a.ts
deleted file mode 100644
--- a/a.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-const a = 1
-const b = 2
`)
    const [placed] = anchorThreads([stored({ path: 'a.ts', line: 2, side: 'right', originalLine: 2 })], deleted)

    expect(placed!.outdated).toBe(true)
  })

  test('a file this diff does not touch leaves its threads where they were', () => {
    const [placed] = anchorThreads([stored({ path: 'untouched.ts', line: 7 })], files)

    expect(placed).toMatchObject({ path: 'untouched.ts', line: 7, outdated: false })
  })

  test('a rename carries the thread to the new path', () => {
    const renamed = parseDiff(`diff --git a/old.ts b/new.ts
rename from old.ts
rename to new.ts
--- a/old.ts
+++ b/new.ts
@@ -1 +1 @@
-a
+b
`)
    const [placed] = anchorThreads([stored({ path: 'old.ts', line: 1 })], renamed)

    expect(placed!.path).toBe('new.ts')
  })
})

describe('anchorThreadsToFile', () => {
  const [file] = parseDiff(diff)

  test('anchors only the threads that belong to the file', () => {
    const threads = [stored({ id: 1, path: 'a.ts' }), stored({ id: 2, path: 'b.ts' })]

    expect(anchorThreadsToFile(threads, file!).map(t => t.id)).toEqual([1])
  })

  test('gives the same answer as anchoring against the whole diff', () => {
    const threads = [stored({ line: 2, side: 'left', originalLine: 2 })]

    expect(anchorThreadsToFile(threads, file!)).toEqual(anchorThreads(threads, [file!]))
  })

  test('a file with no threads does no work', () => {
    expect(anchorThreadsToFile([stored({ path: 'b.ts' })], file!)).toEqual([])
  })

  test('follows a rename by the path the thread was written against', () => {
    const [renamed] = parseDiff(`diff --git a/old.ts b/new.ts
rename from old.ts
rename to new.ts
--- a/old.ts
+++ b/new.ts
@@ -1 +1 @@
-a
+b
`)

    expect(anchorThreadsToFile([stored({ path: 'old.ts', line: 1 })], renamed!)).toHaveLength(1)
  })
})

/**
 * A settled conversation folds down to one line.
 *
 * Folded rather than dropped: it is still the record of why the code looks
 * like this. `<details>` rather than a class the client toggles, because this
 * markup is also what the server-rendered page sends and that page runs no
 * JavaScript at all.
 */
describe('a resolved thread', () => {
  test('is a details element, so it opens in place with no script', () => {
    const html = renderThread(thread({ resolved: true }))

    expect(html).toContain('<details class="is-resolved thread">')
    expect(html).toContain('<summary')
  })

  test('says how many comments are folded away', () => {
    expect(renderThread(thread({ resolved: true }))).toContain('1 comment')
  })

  test('still carries the whole conversation and its reply form', () => {
    const html = renderThread(thread({ resolved: true }))

    expect(html).toContain('comment-body')
    expect(html).toContain('thread-reply')
  })

  test('an unresolved thread is not folded', () => {
    const html = renderThread(thread())

    expect(html).toContain('<article class="thread">')
    expect(html).not.toContain('<details')
  })
})
