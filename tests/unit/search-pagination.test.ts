/**
 * Paging through search results a reader may see.
 *
 * The index holds every document, private ones included, and the visibility
 * filter removes what this reader may not see. Pages have to be counted after
 * that removal, or page 2 starts somewhere other than where page 1 ended. The
 * old walk asked the index for its own page 2 at five times the page size, so
 * for a page of 20 the second page began at hit 100.
 */

import { describe, expect, test } from 'bun:test'
import { readablePage } from '../../app/Actions/Search/run'

/** An index of `count` hits, numbered from 1, that pages the way Typesense does. */
function index(count: number) {
  const hits = Array.from({ length: count }, (_, i) => i + 1)
  const requests: Array<{ page: number, size: number }> = []

  return {
    requests,
    fetch: async (page: number, size: number) => {
      requests.push({ page, size })
      return hits.slice((page - 1) * size, page * size)
    },
  }
}

const everything = async (hits: number[]) => hits
const evenOnly = async (hits: number[]) => hits.filter(hit => hit % 2 === 0)

describe('readablePage', () => {
  test('page two starts where page one ended', async () => {
    const corpus = index(500)
    const first = await readablePage({ page: 1, perPage: 20, fetch: corpus.fetch, readable: everything })
    const second = await readablePage({ page: 2, perPage: 20, fetch: corpus.fetch, readable: everything })

    expect(first.results).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
    expect(second.results).toEqual(Array.from({ length: 20 }, (_, i) => i + 21))
  })

  test('pages are counted in readable hits, so filtered ones are skipped, not lost', async () => {
    const corpus = index(500)
    const second = await readablePage({ page: 2, perPage: 10, fetch: corpus.fetch, readable: evenOnly })

    // The 11th to 20th readable hits: 22, 24, ... 40.
    expect(second.results).toEqual(Array.from({ length: 10 }, (_, i) => 22 + i * 2))
    expect(second.hasMore).toBe(true)
  })

  test('says whether there is a next page without inventing a total', async () => {
    const page = await readablePage({ page: 1, perPage: 20, fetch: index(500).fetch, readable: everything })

    expect(page.hasMore).toBe(true)
    expect(page.total).toBeNull()
  })

  test('counts exactly when it reaches the end', async () => {
    const page = await readablePage({ page: 1, perPage: 20, fetch: index(7).fetch, readable: evenOnly })

    expect(page.results).toEqual([2, 4, 6])
    expect(page.hasMore).toBe(false)
    expect(page.total).toBe(3)
  })

  test('the last page has no next page', async () => {
    const page = await readablePage({ page: 3, perPage: 10, fetch: index(30).fetch, readable: everything })

    expect(page.results).toHaveLength(10)
    expect(page.hasMore).toBe(false)
    expect(page.total).toBe(30)
  })

  test('a page past the end is empty', async () => {
    const page = await readablePage({ page: 9, perPage: 10, fetch: index(30).fetch, readable: everything })

    expect(page.results).toEqual([])
    expect(page.hasMore).toBe(false)
  })

  test('one request fills an ordinary first page', async () => {
    const corpus = index(500)
    await readablePage({ page: 1, perPage: 20, fetch: corpus.fetch, readable: everything })

    expect(corpus.requests).toHaveLength(1)
  })

  test('a reader who can see little of the index stops at the scan limit', async () => {
    const corpus = index(100_000)
    const page = await readablePage({ page: 1, perPage: 20, fetch: corpus.fetch, readable: async () => [], scanLimit: 1000 })

    expect(page.results).toEqual([])
    expect(page.hasMore).toBe(false)
    expect(corpus.requests.reduce((sum, request) => sum + request.size, 0)).toBeLessThanOrEqual(1000)
  })
})
