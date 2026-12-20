// Clamping a requested range to a file that exists.
//
// Every case here is arithmetic at an edge, which is where a windowed view goes
// wrong: a range starting past the end renders an empty table, and an empty
// table reads as an empty file rather than as a bad request.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BLOB_WINDOW_LINES, blobWindowFor, MAX_LINE_CHARS, MAX_WINDOW_CHARS, readBlobWindow } from '../../app/Actions/Browse/blobWindow'

describe('blobWindowFor', () => {
  test('no request at all is the first window', () => {
    expect(blobWindowFor(41_988)).toEqual({ from: 1, to: BLOB_WINDOW_LINES })
  })

  test('a file shorter than a window is the whole file', () => {
    expect(blobWindowFor(12)).toEqual({ from: 1, to: 12 })
  })

  test('a window in the middle is exactly the size asked for', () => {
    expect(blobWindowFor(41_988, 2001, 2000)).toEqual({ from: 2001, to: 4000 })
  })

  test('a window running off the end is pulled back so it is still a window', () => {
    // 4,001 would leave a hundred lines on screen with two thousand of room.
    // The reader asked for the end of the file, so they get the end of it.
    expect(blobWindowFor(4100, 4001, 2000)).toEqual({ from: 2101, to: 4100 })
  })

  test('a start past the end lands on the last window rather than on nothing', () => {
    // Not `{ from: 9999, to: 4100 }`, which renders an empty table for a file
    // that plainly has lines in it - and not the last line alone, which reads
    // as a file one line long. A stale link to line 9,999 shows the end.
    expect(blobWindowFor(4100, 9999)).toEqual({ from: 2101, to: 4100 })
  })

  test('a start before the first line is the first line', () => {
    expect(blobWindowFor(500, 0)).toEqual({ from: 1, to: 500 })
    expect(blobWindowFor(500, -20)).toEqual({ from: 1, to: 500 })
  })

  test('an empty file asks for nothing rather than for line one', () => {
    expect(blobWindowFor(0)).toEqual({ from: 1, to: 0 })
  })

  test('a request for more than a window gets a window', () => {
    // The ceiling is the server's, not the caller's: a query string asking for
    // four hundred thousand lines is a request to render the failure mode this
    // exists to prevent.
    expect(blobWindowFor(500_000, 1, 400_000)).toEqual({ from: 1, to: BLOB_WINDOW_LINES })
  })

  test('a fractional or absent count is treated as a whole number of lines', () => {
    expect(blobWindowFor(100, 1.7, 10.2)).toEqual({ from: 1, to: 10 })
  })
})

/*
 * A window is lines, and a line has no size of its own.
 *
 * A minified bundle or a one-line JSON dump is one line of many megabytes, so a
 * window of "two thousand lines" was the whole file: held in memory on the way
 * through, highlighted, and sent. These read real blobs through git, because
 * the bound that matters is the one on the reading, not on a function's input.
 */
describe('readBlobWindow bounds what it keeps', () => {
  const fixture = { root: '', gitDir: '', commit: '' }

  async function git(...args: string[]): Promise<string> {
    return (await Bun.$`git --git-dir ${fixture.gitDir} ${args}`.quiet().text()).trim()
  }

  beforeAll(async () => {
    fixture.root = mkdtempSync(join(tmpdir(), 'reviewos-blob-window-'))
    fixture.gitDir = join(fixture.root, 'fixture.git')
    await Bun.$`git init --quiet --bare ${fixture.gitDir}`.quiet()

    const write = async (name: string, text: string): Promise<string> => {
      const file = join(fixture.root, name)
      writeFileSync(file, text)

      return await git('hash-object', '-w', file)
    }

    const long = await write('long.txt', `short\n${'x'.repeat(3 * 1024 * 1024)}\nend\n`)
    const wide = await write('wide.txt', `${Array.from({ length: 1500 }, () => 'y'.repeat(MAX_LINE_CHARS)).join('\n')}\n`)

    const listing = join(fixture.root, 'tree.txt')
    writeFileSync(listing, `100644 blob ${long}\tlong.txt\n100644 blob ${wide}\twide.txt\n`)
    const tree = (await Bun.$`git --git-dir ${fixture.gitDir} mktree < ${listing}`.quiet().text()).trim()

    fixture.commit = (await Bun.$`git --git-dir ${fixture.gitDir} -c user.name=t -c user.email=t@example.com commit-tree ${tree} -m fixture`.quiet().text()).trim()
  })

  afterAll(() => {
    // Only the directory this test made, by the name it was made with.
    if (fixture.root.startsWith(join(tmpdir(), 'reviewos-blob-window-')))
      rmSync(fixture.root, { recursive: true, force: true })
  })

  test('cuts a line past its ceiling and says how much it left out', async () => {
    const window = await readBlobWindow(fixture.gitDir, fixture.commit, 'long.txt')

    expect(window.error).toBeNull()
    expect(window.total).toBe(3)
    expect(window.lines[0]).toBe('short')
    expect(window.lines[2]).toBe('end')
    expect(window.lines[1]!.length).toBeLessThan(MAX_LINE_CHARS + 200)
    expect(window.lines[1]).toContain(`${(3 * 1024 * 1024 - MAX_LINE_CHARS).toLocaleString('en-US')} more characters`)
    expect(window.truncatedLines).toBe(1)
  })

  test('and so does the last window, reached from past the end', async () => {
    const window = await readBlobWindow(fixture.gitDir, fixture.commit, 'long.txt', { from: 50 })

    expect(window.lines.join('').length).toBeLessThan(MAX_LINE_CHARS + 400)
    expect(window.lines.at(-1)).toBe('end')
  })

  test('stops a window at its character ceiling, keeping it contiguous', async () => {
    const window = await readBlobWindow(fixture.gitDir, fixture.commit, 'wide.txt')

    expect(window.total).toBe(1500)
    expect(window.from).toBe(1)
    expect(window.lines.length).toBeLessThan(1500)
    expect(window.lines.length).toBeGreaterThan(0)
    expect(window.lines.join('').length).toBeLessThanOrEqual(MAX_WINDOW_CHARS)
    // Shorter rather than gapped: the next window starts where this one ended.
    expect(window.lines.length).toBe(Math.floor(MAX_WINDOW_CHARS / MAX_LINE_CHARS))
    expect(window.lines.length).toBeLessThan(BLOB_WINDOW_LINES)
  })
})
