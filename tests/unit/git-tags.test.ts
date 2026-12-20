import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseTagHeads, tagsWithHeads } from '../../app/Actions/Git/tags'

/**
 * Every tag and its commit from one `for-each-ref`.
 *
 * The page this serves used to run `git log -1` per tag, up to two hundred
 * processes a view. The parse is the part that can quietly go wrong: an
 * annotated tag's own fields describe the tag object, so its subject would be
 * the tag message and its sha the tag's, not the commit's.
 */
describe('parsing for-each-ref output', () => {
  const F = '\u0000'
  const R = '\u001E'

  test('reads a lightweight tag from its own fields', () => {
    const out = ['v1', 'commit', 'aaa', 'first', 'Ada', '2026-01-01T00:00:00+00:00', '', '', '', '', ''].join(F) + R

    expect(parseTagHeads(out)).toEqual([{ name: 'v1', head: { sha: 'aaa', subject: 'first', authorName: 'Ada', when: '2026-01-01T00:00:00+00:00' } }])
  })

  test('reads an annotated tag from the commit it points at', () => {
    const out = `\n${['v2', 'tag', 'ttt', 'the tag message', '', '', 'commit', 'bbb', 'second', 'Grace', '2026-02-01T00:00:00+00:00'].join(F)}${R}`

    expect(parseTagHeads(out)[0]).toEqual({ name: 'v2', head: { sha: 'bbb', subject: 'second', authorName: 'Grace', when: '2026-02-01T00:00:00+00:00' } })
  })

  test('gives no head for a tag on something that is not a commit', () => {
    const out = ['tree-tag', 'tree', 'ccc', '', '', '', '', '', '', '', ''].join(F) + R

    expect(parseTagHeads(out)).toEqual([{ name: 'tree-tag', head: null }])
  })

  test('ignores empty output', () => {
    expect(parseTagHeads('')).toEqual([])
  })
})

describe('against a real repository', () => {
  let scratch = ''

  /** `date` sets the committer and tagger date too, which is what `creatordate` sorts by. */
  async function git(date: string, ...args: string[]): Promise<string> {
    const process = Bun.spawn(['git', '-C', join(scratch, 'work'), ...args], {
      env: {
        ...Bun.env,
        GIT_AUTHOR_NAME: 'Ada',
        GIT_AUTHOR_EMAIL: 'ada@example.com',
        GIT_COMMITTER_NAME: 'Ada',
        GIT_COMMITTER_EMAIL: 'ada@example.com',
        GIT_CONFIG_NOSYSTEM: '1',
        HOME: scratch,
        ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const out = await new Response(process.stdout).text()
    await process.exited

    return out
  }

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'reviewos-tags-'))
    Bun.spawnSync(['git', 'init', '-q', '-b', 'main', join(scratch, 'work')])
    await Bun.write(join(scratch, 'work', 'a.txt'), 'one')
    await git('', 'add', '.')
    await git('2026-01-01T00:00:00Z', 'commit', '-q', '-m', 'first commit')
    await git('', 'tag', 'v1')
    await Bun.write(join(scratch, 'work', 'a.txt'), 'two')
    await git('2026-02-01T00:00:00Z', 'commit', '-q', '-am', 'second commit')
    await git('2026-02-02T00:00:00Z', 'tag', '-a', 'v2', '-m', 'release two')
  })

  afterAll(async () => {
    // Only the directory this file made, by the name it was given.
    if (scratch.includes('reviewos-tags-'))
      await rm(scratch, { recursive: true, force: true })
  })

  test('lists every tag, newest first, with the commit and not the tag message', async () => {
    const tags = await tagsWithHeads(join(scratch, 'work', '.git'))
    const head = (await git('', 'rev-parse', 'HEAD')).trim()

    expect(tags.map(tag => tag.name)).toEqual(['v2', 'v1'])
    expect(tags[0]!.head?.sha).toBe(head)
    expect(tags[0]!.head?.subject).toBe('second commit')
    expect(tags[1]!.head?.subject).toBe('first commit')
    expect(tags[1]!.head?.authorName).toBe('Ada')
  })

  test('honours the limit', async () => {
    expect(await tagsWithHeads(join(scratch, 'work', '.git'), 1)).toHaveLength(1)
  })
})
