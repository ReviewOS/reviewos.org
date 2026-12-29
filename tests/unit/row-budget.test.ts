import type { DiffFile } from '../../app/Actions/Pull/diff'
import { describe, expect, test } from 'bun:test'
import { parseDiff } from '../../app/Actions/Pull/diff'
import { DEFAULT_SSR_DIFF_ROW_LIMIT, diffRowCount, filesPastRowLimit, renderUndrawnFile, ssrDiffRowLimit } from '../../app/Actions/Pull/rowBudget'

function added(path: string, lines: number): DiffFile {
  const body = Array.from({ length: lines }, (unused, index) => `+line ${index}`).join('\n')
  return parseDiff(`diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines} @@\n${body}\n`)[0]!
}

describe('how much of a diff one page draws', () => {
  test('counts the lines and the hunk separators', () => {
    expect(diffRowCount(added('a.ts', 20))).toBe(21)
  })

  test('a change that fits is drawn whole', () => {
    expect(filesPastRowLimit([added('a.ts', 20), added('b.ts', 20)], 42).size).toBe(0)
  })

  test('a file too big for the page does not cost the files after it their place', () => {
    const files = [added('a.ts', 20), added('bun.lock', 500), added('b.ts', 20)]
    expect([...filesPastRowLimit(files, 100)]).toEqual([1])
  })

  test('a limit that is not a number is the default, never zero', () => {
    for (const value of [undefined, '', 'lots', '0', '-5'])
      expect(ssrDiffRowLimit(value)).toBe(DEFAULT_SSR_DIFF_ROW_LIMIT)
    expect(ssrDiffRowLimit('250')).toBe(250)
  })
})

describe('a file the page does not draw', () => {
  test('keeps its name and size, and links to where it can be read', () => {
    const html = renderUndrawnFile(added('src/<b>.ts', 20), { reviewUrl: '/o/r/pull/1/files', fileUrl: '?tab=files&file=x', threads: 2, limit: 100 })

    expect(html).toContain('id="file-src/&lt;b&gt;.ts"')
    expect(html).toContain('href="?tab=files&amp;file=x"')
    expect(html).toContain('href="/o/r/pull/1/files"')
    expect(html).toContain('2 review threads')
    expect(html).not.toContain('line 0')
  })

  test('is not offered a page of its own that could not draw it either', () => {
    const html = renderUndrawnFile(added('bun.lock', 500), { reviewUrl: '/o/r/pull/1/files', fileUrl: '?tab=files&file=bun.lock', limit: 100 })

    expect(html).not.toContain('file=bun.lock')
    expect(html).toContain('href="/o/r/pull/1/files"')
  })
})
