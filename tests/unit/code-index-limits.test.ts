// Instance-wide code search against real repositories: what it must still find,
// and what it must not be made to cost.
//
//  - A file the index skipped - too large, a line too long - is one `git grep`
//    still reads. The shard used to leave it out entirely, so the bitmap said
//    "cannot match" and the search never looked.
//  - A search the index cannot narrow greps whole trees. It used to do that for
//    up to 500 repositories with no overall deadline, holding the background
//    git slots scans and imports share.
//
// The repositories are created in a directory this test makes and removes by
// name, and the shards it writes are removed by the ids it chose.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildShard, MAX_INDEXED_BYTES, removeShard, writeShard } from '../../app/Actions/CodeIndex/build'
import { candidatePaths, searchInstance, type Searchable } from '../../app/Actions/CodeIndex/search'
import { candidates, decodeShard, decodeSummary, emptyShard, encodeShard, trigrams } from '../../app/Actions/CodeIndex/trigram'

const root = join('/private/tmp/claude-501/s/258056076400/scratchpad', `code-index-limits-${process.pid}`)
const base = 1_900_000_000 + Math.floor(Math.random() * 50_000_000)
const shardIds: number[] = []

function git(cwd: string, args: string[]): void {
  const result = Bun.spawnSync(['git', ...args], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' },
  })
  if (result.exitCode !== 0)
    throw new Error(`git ${args.join(' ')}: ${result.stderr.toString()}`)
}

/** A repository with these files committed on `main`. */
function repository(name: string, files: Record<string, string>): string {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-q', '-b', 'main'])
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), contents)
  }
  return dir
}

async function commit(dir: string): Promise<string> {
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', 'init'])
  return join(dir, '.git')
}

function searchable(id: number, name: string, diskPath: string): Searchable {
  return { id, owner: 'test', name, diskPath, defaultBranch: 'main' }
}

let skippedRepo: Searchable
const plain: Searchable[] = []

beforeAll(async () => {
  mkdirSync(root, { recursive: true })

  // One ordinary file, one too large to index and one minified bundle. The
  // marker is only in the two the index skips.
  const big = `${'// filler line for a large generated file\n'.repeat(Math.ceil((MAX_INDEXED_BYTES + 4096) / 42))}const zebraMarkerQuux = 1\n`
  const bundle = `var a=1;${'b=2;'.repeat(1000)}window.zebraMarkerQuux=3;\n`

  const dir = repository('skipped', {
    'src/ordinary.ts': 'export const hello = 1\n',
    'dist/huge.js': big,
    'dist/app.min.js': bundle,
  })
  const diskPath = await commit(dir)

  const id = base
  const shard = await buildShard(diskPath, 'main')
  await writeShard(id, shard!)
  shardIds.push(id)
  skippedRepo = searchable(id, 'skipped', diskPath)

  // Six repositories with no shard at all, so none of them can be narrowed.
  for (let i = 0; i < 6; i++) {
    const name = `plain${i}`
    const path = await commit(repository(name, { 'a.txt': 'needle in here\n' }))
    plain.push(searchable(base + 100 + i, name, path))
  }
}, 60_000)

afterAll(async () => {
  for (const id of shardIds)
    await removeShard(id)
  rmSync(root, { recursive: true, force: true })
})

describe('files the index did not read', () => {
  test('are named in the shard', async () => {
    const shard = await buildShard(skippedRepo.diskPath, 'main')

    expect(shard!.paths).toEqual(['src/ordinary.ts'])
    expect(shard!.unindexed.sort()).toEqual(['dist/app.min.js', 'dist/huge.js'])
  })

  test('are candidates even when the bitmap rules the query out', async () => {
    const paths = await candidatePaths(skippedRepo, { pattern: 'zebraMarkerQuux' })

    expect(paths).not.toBeNull()
    expect([...paths!].sort()).toEqual(['dist/app.min.js', 'dist/huge.js'])
  })

  test('and the search finds what is in them', async () => {
    const outcome = await searchInstance([skippedRepo], { pattern: 'zebraMarkerQuux' })
    const files = outcome.results.flatMap(one => one.matches.map(match => match.path)).sort()

    expect(files).toEqual(['dist/app.min.js', 'dist/huge.js'])
  })

  test('a shard round-trips its unindexed list', () => {
    const shard = emptyShard('main', 'abc')
    shard.unindexed.push('big.bin.txt')
    shard.skipped = 1

    const text = encodeShard(shard)

    expect(decodeShard(text)!.unindexed).toEqual(['big.bin.txt'])
    expect(decodeSummary(text)!.unindexed).toBe(1)
    expect(candidates(decodeShard(text)!, trigrams('anything'))).toEqual(['big.bin.txt'])
  })

  test('an older shard that skipped files without naming them does not narrow', () => {
    const v1 = encodeShard(emptyShard('main', 'abc'))
      .replace('# reviewos code index v2', '# reviewos code index v1')
      .replace('skipped 0', 'skipped 3')
      .replace('unindexed 0\n', '')

    expect(decodeSummary(v1)!.unindexed).toBeNull()
  })
})

describe('a search the index cannot narrow', () => {
  test('greps at most the unnarrowed cap, and says it stopped', async () => {
    const outcome = await searchInstance(plain, { pattern: 'needle', maxUnnarrowed: 2 })

    expect(outcome.searched).toBe(2)
    expect(outcome.skippedUnnarrowed).toBe(4)
    expect(outcome.truncated).toBe(true)
  })

  test('stops at the deadline, and says so', async () => {
    const outcome = await searchInstance(plain, { pattern: 'needle', deadlineMs: 0 })

    expect(outcome.searched).toBe(0)
    expect(outcome.timedOut).toBe(true)
    expect(outcome.truncated).toBe(true)
  })

  test('anonymous callers get the smaller cap', async () => {
    const { ANONYMOUS_MAX_UNNARROWED } = await import('../../app/Actions/CodeIndex/SearchCodeInstanceAction')
    const { DEFAULT_MAX_UNNARROWED } = await import('../../app/Actions/CodeIndex/search')
    const source = await Bun.file(new URL('../../app/Actions/CodeIndex/SearchCodeInstanceAction.ts', import.meta.url)).text()

    expect(ANONYMOUS_MAX_UNNARROWED).toBeLessThan(DEFAULT_MAX_UNNARROWED)
    expect(source).toContain('maxUnnarrowed: viewerId ? DEFAULT_MAX_UNNARROWED : ANONYMOUS_MAX_UNNARROWED')
  })
})
