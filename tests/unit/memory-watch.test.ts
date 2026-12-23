import { describe, expect, test } from 'bun:test'
import { createMemoryWatch, loggablePath } from '../../app/Ops/memoryWatch'

const MB = 1024 * 1024

function watching() {
  const state = { rss: 400 * MB, now: 1_000_000 }
  const lines: string[] = []
  const watch = createMemoryWatch({ rss: () => state.rss, now: () => state.now, warn: line => lines.push(line) })
  return { state, lines, watch }
}

describe('a page process that grows', () => {
  test('says how much, how fast, and which pages were asked for', () => {
    const { state, lines, watch } = watching()
    watch.saw('/acme/api/run/12')
    watch.saw('/acme/api/run/12')
    watch.saw('/explore')
    state.now += 8000
    state.rss = 900 * MB
    watch.sample()

    expect(lines).toEqual(['[memory] page process at 900 MB, up 500 MB in 8s. Pages asked for, newest first: /explore, /acme/api/run/12 x2'])
  })

  test('says so again at the next step, and not in between', () => {
    const { state, lines, watch } = watching()
    for (const mb of [500, 700, 750, 900, 960]) {
      state.rss = mb * MB
      watch.sample()
    }
    expect(lines.length).toBe(2)
  })

  test('is quiet about ordinary movement, and measures from the recent low', () => {
    const { state, lines, watch } = watching()
    for (const mb of [600, 380, 600, 390]) {
      state.rss = mb * MB
      watch.sample()
    }
    expect(lines).toEqual([])
    state.rss = 640 * MB
    watch.sample()
    expect(lines.length).toBe(1)
  })

  test('leaves out pages from long before', () => {
    const { state, lines, watch } = watching()
    watch.saw('/old')
    state.now += 300_000
    state.rss = 300 * MB
    watch.sample()
    watch.saw('/new')
    state.rss = 700 * MB
    watch.sample()
    expect(lines[0]).toContain('/new')
    expect(lines[0]).not.toContain('/old')
  })
})

test('a credential in a path is not written down', () => {
  expect(loggablePath('/unsubscribe/abc')).toBe('/unsubscribe/…')
  expect(loggablePath(`/x/${'a1'.repeat(20)}/y`)).toBe('/x/…/y')
  expect(loggablePath('/stacks/hq.training/run/6651')).toBe('/stacks/hq.training/run/6651')
  expect(loggablePath('/o/a-long-repository-name-without-any-digits/issues')).toBe('/o/a-long-repository-name-without-any-digits/issues')
})
