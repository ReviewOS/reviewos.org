// Every wildcard a workflow accepts, against the pattern that used to hang.
//
// Each matcher compiled its pattern to a regular expression of `.*` or
// `[^/]*`, and a pattern of many stars against a long value without the
// pattern's last character backtracks through every way of dividing the value
// between the stars. The patterns come from workflow files and rules that
// anybody with push access or a settings page writes, so one of them held the
// event loop for as long as it took. These cases finish in milliseconds now
// and did not finish at all before.

import { describe, expect, test } from 'bun:test'
import { matchesBranch } from '../../app/Actions/Workflow/environments'
import { matchGlob, starMatches, starTokens } from '../../app/Actions/Workflow/glob'
import { globMatches as notifyGlob } from '../../app/Actions/Workflow/notifyRules'
import { matchesName } from '../../app/Actions/Workflow/ownerWorkflows'
import { matchesPath } from '../../app/Actions/Workflow/repairPolicy'
import { branchMatches } from '../../app/Actions/Workflow/stepAttributes'
import { GLOB_CACHE_LIMIT, globCacheSize, globMatches as triggerGlob } from '../../app/Actions/Workflow/triggers'

const hostile = `${'*'.repeat(30)}X`
const long = 'a'.repeat(64)

function quickly(check: () => boolean): boolean {
  const started = performance.now()
  const result = check()

  expect(performance.now() - started).toBeLessThan(500)

  return result
}

describe('a pattern of many stars', () => {
  test('is answered in linear time by every matcher', () => {
    expect(quickly(() => triggerGlob(hostile, long))).toBe(false)
    expect(quickly(() => triggerGlob(`${'**'.repeat(15)}X`, long))).toBe(false)
    expect(quickly(() => notifyGlob(hostile, long))).toBe(false)
    expect(quickly(() => branchMatches(hostile, long))).toBe(false)
    expect(quickly(() => matchesBranch(hostile, long))).toBe(false)
    expect(quickly(() => matchesName(hostile, long))).toBe(false)
    expect(quickly(() => matchesPath(hostile, long))).toBe(false)
  })

  test('and still matches when the value has what it asks for', () => {
    expect(triggerGlob(hostile, `${long}X`)).toBe(true)
    expect(notifyGlob(hostile, `${long}X`)).toBe(true)
    expect(matchesName(hostile, `${long}X`)).toBe(true)
  })
})

describe('the matcher keeps the rules the regular expressions had', () => {
  test('`*` in a path stops at a separator and `**` crosses it', () => {
    expect(triggerGlob('docs/*', 'docs/a.md')).toBe(true)
    expect(triggerGlob('docs/*', 'docs/api/index.md')).toBe(false)
    expect(triggerGlob('docs/**', 'docs/api/index.md')).toBe(true)
    expect(triggerGlob('docs/**/x.md', 'docs/x.md')).toBe(true)
    expect(triggerGlob('v?.0', 'v1.0')).toBe(true)
    expect(triggerGlob('v?.0', 'v/.0')).toBe(false)
  })

  test('a dot is a dot, not a wildcard', () => {
    expect(triggerGlob('a.b', 'axb')).toBe(false)
    expect(starMatches('a.b*', 'axb')).toBe(false)
    expect(matchesPath('src/*.ts', 'src/axts')).toBe(false)
  })

  test('a star with no stars around it is anything, separators included', () => {
    expect(starMatches('release/*', 'release/1.2/hotfix')).toBe(true)
    expect(starMatches('*', '')).toBe(true)
    expect(starMatches('a*', 'b')).toBe(false)
  })

  test('a run of stars reads as one', () => {
    expect(starTokens('a***b')).toHaveLength(3)
    expect(matchGlob(starTokens('a***b'), 'ab')).toBe(true)
  })
})

describe('the pattern cache', () => {
  test('stays inside its bound however many patterns go through it', () => {
    for (let at = 0; at < GLOB_CACHE_LIMIT + 50; at++)
      triggerGlob(`unique-${at}-*`, 'x')

    expect(globCacheSize()).toBeLessThanOrEqual(GLOB_CACHE_LIMIT)
  })
})
