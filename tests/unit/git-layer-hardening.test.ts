// The git layer's process, scan and cache invariants, against real git where
// the property only exists with git running.
//
// Each test names the defect it pins. Most of them were silent: a helper left
// running after its leader was killed, a push scanned as its newest hundred
// commits and reported complete, an archive cached under a key that did not
// cover what was inside it.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commitsCursor, parseCommitsCursor } from '../../app/Actions/Browse/CommitsAction'
import { LocalBlobStore, useBlobStore } from '../../app/Actions/Git/blobs'
import { archiveCacheKey, archivePrefix } from '../../app/Actions/Git/download'
import { gitEnvironment, gitSubcommand, killGitTree, spawnGitLimited } from '../../app/Actions/Git/git'
import { lfsPrefix, relocateLfsObjects, retiredLfsPrefix } from '../../app/Actions/Git/lfs'
import { countLoggedCommits, SCAN_COMMIT_LIMIT, scanMalwareUpdate, scanUpdate } from '../../app/Actions/Git/scan'
import { stdoutStream } from '../../app/Actions/Git/stream'

let root: string
let repository: string

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.test',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.test',
}

function git(cwd: string, args: string[], input?: string): string {
  const result = spawnSync('git', args, { cwd, env, input })
  if (result.status !== 0)
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.toString().trim()
}

/** Whether a pid is still a live process. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch {
    return false
  }
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'reviewos-git-hardening-'))
  repository = join(root, 'work')
  git(root, ['init', '-q', '-b', 'main', repository])

  // One more commit than the scan limit, each adding a file, through
  // fast-import: a hundred `git commit` processes would be most of the test.
  const lines: string[] = []
  for (let index = 1; index <= SCAN_COMMIT_LIMIT + 1; index += 1) {
    const body = `file ${index}\n`
    lines.push('commit refs/heads/main', `mark :${index}`, `committer Test <test@example.test> ${1_700_000_000 + index} +0000`, 'data 2', `c${index % 10}`)
    if (index > 1)
      lines.push(`from :${index - 1}`)
    lines.push(`M 100644 inline f${index}.txt`, `data ${Buffer.byteLength(body)}`, body)
  }
  git(repository, ['fast-import', '--quiet'], `${lines.join('\n')}\n`)
})

afterAll(() => {
  useBlobStore(null)
  rmSync(root, { recursive: true, force: true })
})

describe('process groups', () => {
  test('killGitTree takes down a helper git started, not only git', async () => {
    // A shell alias stands in for `upload-pack` running `pack-objects`: git
    // starts a child, the child starts a grandchild, and only the leader's pid
    // is known. Killing one pid left the grandchild running. The grandchild's
    // pid is written to a file rather than stdout, because Bun hands a child's
    // stdout to an iterator late enough that the test would be timing that.
    const pidFile = join(root, 'helper.pid')
    const child = await spawnGitLimited('background', join(repository, '.git'), [
      '-c',
      `alias.helpers=!sh -c 'sleep 30 & echo $! > ${pidFile}; wait'`,
      'helpers',
    ])
    expect(child).not.toBeNull()

    let helper = 0
    try {
      for (let wait = 0; wait < 250 && helper === 0; wait += 1) {
        await Bun.sleep(20)
        helper = Number(await Bun.file(pidFile).text().catch(() => '0')) || 0
      }
      expect(helper).toBeGreaterThan(0)
      expect(alive(helper)).toBe(true)

      // The reader walking away is what kills it, through `stdoutStream`.
      await stdoutStream(child!).cancel()
      for (let wait = 0; wait < 100 && alive(helper); wait += 1)
        await Bun.sleep(20)

      expect(alive(helper)).toBe(false)
    }
    finally {
      killGitTree(child!)
      if (helper > 0 && alive(helper))
        process.kill(helper, 'SIGKILL')
    }
  }, 15_000)

  test('the metric label skips -c and its value', () => {
    expect(gitSubcommand(['-c', 'uploadpack.allowReachableSHA1InWant=true', 'upload-pack', '--stateless-rpc'])).toBe('upload-pack')
    expect(gitSubcommand(['--no-pager', 'log', '-1'])).toBe('log')
    expect(gitSubcommand([])).toBe('unknown')
  })

  test('git never reads the server account\'s global config', () => {
    expect(gitEnvironment().GIT_CONFIG_GLOBAL).toBe('/dev/null')
  })
})

describe('scan limits are reported, not silent', () => {
  test('a created branch past the commit limit scans as truncated', async () => {
    const tip = git(repository, ['rev-parse', 'main'])
    const result = await scanUpdate(join(repository, '.git'), '0'.repeat(40), tip)

    expect(result.truncated).toBe(true)
  })

  test('and one within it does not', async () => {
    const tip = git(repository, ['rev-parse', 'main'])
    const before = git(repository, ['rev-parse', 'main~5'])

    expect((await scanUpdate(join(repository, '.git'), before, tip)).truncated).toBe(false)
  })

  test('the malware pass says so too, and reads only blobs within budget', async () => {
    const tip = git(repository, ['rev-parse', 'main'])
    const whole = await scanMalwareUpdate(join(repository, '.git'), '0'.repeat(40), tip)
    expect(whole.truncated).toBe(true)

    // Every file here is under ten bytes. A budget of seven skips the ones of
    // eight or more without reading them, and says the scan was partial.
    const before = git(repository, ['rev-parse', 'main~12'])
    const budgeted = await scanMalwareUpdate(join(repository, '.git'), before, tip, { maxBlobBytes: 7 })
    expect(budgeted.truncated).toBe(true)
    expect(budgeted.scannedBlobs).toBe(0)

    const inBudget = await scanMalwareUpdate(join(repository, '.git'), before, tip)
    expect(inBudget.truncated).toBe(false)
    expect(inBudget.scannedBlobs).toBe(12)
  })

  test('a scan whose list cannot be read is incomplete, not clean', async () => {
    const result = await scanMalwareUpdate(join(root, 'not-a-repository.git'), '1'.repeat(40), '2'.repeat(40))

    expect(result.findings).toEqual([])
    expect(result.truncated).toBe(true)
  })

  test('counting logged commits reads only commit headers', () => {
    const log = `commit ${'a'.repeat(40)}\nAuthor: x\n\n    commit ${'b'.repeat(40)}\n+commit ${'c'.repeat(40)}\ncommit ${'d'.repeat(40)}\n`
    expect(countLoggedCommits(log)).toBe(2)
  })
})

describe('archive cache keys', () => {
  const commit = 'a'.repeat(40)

  test('differ by repository and by prefix, because both are inside the bytes', () => {
    const publicKey = archiveCacheKey(commit, 'zip', { repositoryId: 1, prefix: archivePrefix('widgets', 'main') })

    expect(archiveCacheKey(commit, 'zip', { repositoryId: 2, prefix: archivePrefix('widgets', 'main') })).not.toBe(publicKey)
    expect(archiveCacheKey(commit, 'zip', { repositoryId: 1, prefix: archivePrefix('widgets', 'v1.0') })).not.toBe(publicKey)
    expect(archiveCacheKey(commit, 'zip', { repositoryId: 1, prefix: archivePrefix('widgets', 'main') })).toBe(publicKey)
  })
})

describe('commit cursors', () => {
  test('carry the pinned tip and the offset into its walk', () => {
    const tip = 'b'.repeat(40)

    expect(parseCommitsCursor(commitsCursor(tip, 30))).toEqual({ tip, offset: 30 })
    // An older cursor - a bare sha - is not mistaken for the new shape.
    expect(parseCommitsCursor(tip)).toBeNull()
  })
})

describe('LFS objects follow the repository', () => {
  test('a rename moves them, and a delete moves them aside', async () => {
    const store = new LocalBlobStore(join(root, 'blobs'))
    useBlobStore(store)

    const oid = 'c'.repeat(64)
    const at = (prefix: string) => `${prefix}/${oid.slice(0, 2)}/${oid.slice(2, 4)}/${oid}`
    await store.put(at(lfsPrefix('acme', 'old')), 'large file')

    await relocateLfsObjects(lfsPrefix('acme', 'old'), lfsPrefix('acme', 'new'))
    expect(await store.stat(at(lfsPrefix('acme', 'old')))).toBeNull()
    expect((await store.stat(at(lfsPrefix('acme', 'new'))))?.size).toBe('large file'.length)

    const retired = retiredLfsPrefix('acme', 'new', 1234)
    await relocateLfsObjects(lfsPrefix('acme', 'new'), retired)
    expect(await store.stat(at(lfsPrefix('acme', 'new')))).toBeNull()
    expect(await store.stat(at(retired))).not.toBeNull()
  })
})

