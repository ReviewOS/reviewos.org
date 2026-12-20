// Coverage, parsed and rendered. The honesty rule is most of what is held:
// absence of data must render nothing, because a marker that defaults to
// "covered" is the diff lying about the one thing this exists to say.

import { describe, expect, test } from 'bun:test'
import { decodeLineRanges, encodeLineRanges, MAX_DECODED_LINES, parseLcov } from '../../app/Actions/Checks/coverage'
import { parseDiff } from '../../app/Actions/Pull/diff'
import { renderDiffRows } from '../../app/Actions/Pull/rows'

describe('parseLcov', () => {
  test('splits hits from misses, per file', () => {
    const report = [
      'TN:',
      'SF:src/app.ts',
      'DA:1,5',
      'DA:2,0',
      'DA:3,1',
      'end_of_record',
      'SF:src/other.ts',
      'DA:10,0',
      'end_of_record',
    ].join('\n')

    const parsed = parseLcov(report)

    expect(parsed.get('src/app.ts')?.covered).toEqual([1, 3])
    expect(parsed.get('src/app.ts')?.uncovered).toEqual([2])
    expect(parsed.get('src/other.ts')?.uncovered).toEqual([10])
  })

  test('skips what it does not speak, and survives CRLF', () => {
    const report = 'SF:a.ts\r\nFN:1,main\r\nBRDA:1,0,0,1\r\nDA:junk,1\r\nDA:4,0\r\nend_of_record\r\n'

    const parsed = parseLcov(report)

    expect(parsed.get('a.ts')?.uncovered).toEqual([4])
    expect(parsed.get('a.ts')?.covered).toEqual([])
  })

  test('an empty report names no files', () => {
    expect(parseLcov('').size).toBe(0)
  })
})

const DIFF = `diff --git a/app.ts b/app.ts
index 0000000..1111111 100644
--- a/app.ts
+++ b/app.ts
@@ -1,3 +1,4 @@
 const keep = 1
-const old = 2
+const changed = 2
+const added = 3
 const tail = 4
`

describe('the marker in the diff', () => {
  test('lands only on added lines the report calls uncovered', () => {
    const file = parseDiff(DIFF)[0]!

    // Line 2 is the changed line, line 3 the added one; only 3 is uncovered.
    const html = renderDiffRows(file, { layout: 'unified', uncoveredLines: new Set([3]) })

    const rows = html.split('<tr')
    const flagged = rows.filter(row => row.includes('is-uncovered'))

    expect(flagged.length).toBe(1)
    expect(flagged[0]).toContain('untested')
    expect(flagged[0]!.replace(/<[^>]+>/g, '')).toContain('added')
  })

  test('a removed line whose old number collides with the set is never marked', () => {
    const file = parseDiff(DIFF)[0]!

    // Old line 2 is removed; new line 2 is in the set. Only the ADDED line 2
    // may carry the mark.
    const html = renderDiffRows(file, { layout: 'unified', uncoveredLines: new Set([2]) })
    const flagged = html.split('<tr').filter(row => row.includes('is-uncovered'))

    expect(flagged.length).toBe(1)
    expect(flagged[0]).toContain('line-added')
  })

  test('no report renders byte-identical markup to before the feature', () => {
    const file = parseDiff(DIFF)[0]!

    const plain = renderDiffRows(file, { layout: 'unified' })
    const empty = renderDiffRows(file, { layout: 'unified', uncoveredLines: new Set() })

    expect(empty).toBe(plain)
    expect(plain).not.toContain('is-uncovered')
  })

  test('the split layout marks the same line, on the new side only', () => {
    const file = parseDiff(DIFF)[0]!

    const html = renderDiffRows(file, { layout: 'split', uncoveredLines: new Set([3]) })
    const flagged = html.split('<tr').filter(row => row.includes('is-uncovered'))

    expect(flagged.length).toBe(1)
    expect(flagged[0]).toContain('data-side="new"')
  })
})

describe('line runs, as stored', () => {
  test('collapse consecutive lines and leave lone ones as numbers', () => {
    expect(encodeLineRanges([5, 1, 2, 3, 9, 10, 3])).toBe('[[1,3],5,[9,10]]')
    expect(encodeLineRanges([])).toBe('[]')
  })

  test('read back to the same lines', () => {
    const lines = [1, 2, 3, 7, 8, 40, 41, 42, 43, 100]
    expect([...decodeLineRanges(encodeLineRanges(lines))!].sort((a, b) => a - b)).toEqual(lines)
  })

  test('a list of every line, the format before runs, reads unchanged', () => {
    expect([...decodeLineRanges('[3,4,9]')!]).toEqual([3, 4, 9])
  })

  test('a long covered file is a few bytes, where a list of lines overflowed the column', () => {
    const lines = Array.from({ length: 30_000 }, (_, index) => index + 1)
    expect(encodeLineRanges(lines)).toBe('[[1,30000]]')
    expect(JSON.stringify(lines).length).toBeGreaterThan(65_535)
  })

  test('anything else is no data, never "covered"', () => {
    expect(decodeLineRanges('not json')).toBeNull()
    expect(decodeLineRanges('{"a":1}')).toBeNull()
    expect(decodeLineRanges('[[5,2]]')).toBeNull()
    expect(decodeLineRanges('["x"]')).toBeNull()
  })

  test('and a run too long to be a real file is refused rather than expanded', () => {
    expect(decodeLineRanges(`[[1,${MAX_DECODED_LINES + 1}]]`)).toBeNull()
  })
})
