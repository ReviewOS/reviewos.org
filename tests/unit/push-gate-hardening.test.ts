// The push gate's failure modes, each of which used to end in "allowed".
//
// Every case here is a way a push could reach the repository without being
// judged: a ref line the parser could not read, a hook that could not reach
// the gate, a gzip body nobody bounded, a deploy key nobody asked about the
// archive, a rule that only the merge button read. The pure halves are tested
// here; `tests/e2e/push-gate-hardening.test.ts` drives the same rules through
// a real `git push`.

import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { preReceiveScript } from '../../app/Actions/Git/hooks'
import { allowsUpdate, decidePush } from '../../app/Actions/Git/protection'
import { isValidRefName, parseRefLines, parseRefUpdate, ZERO_SHA } from '../../app/Actions/Git/push'
import { GitRequestBodyTooLarge, gitRequestBody, peekGitRequestBody } from '../../app/Actions/Git/requestBody'
import { deployKeyMay } from '../../app/Actions/Keys/deploy'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)

describe('ref lines git writes and the gate must read', () => {
  /** Every one of these is a name `git check-ref-format` accepts. */
  const legal = [
    'refs/heads/fix+aws',
    'refs/heads/user@host',
    'refs/heads/issue#12',
    'refs/heads/caf\u00E9',
    'refs/heads/\u65E5\u672C',
    'refs/heads/no\u00A0break',
    'refs/heads/main;rm',
    `refs/heads/${'x'.repeat(300)}`,
    'refs/tags/v1.0.0+build',
  ]

  test('reads names the old allow-list dropped', () => {
    for (const ref of legal) {
      expect(isValidRefName(ref), ref).toBe(true)
      expect(parseRefUpdate(`${A} ${B} ${ref}`)?.ref, ref).toBe(ref)
    }
  })

  test('still refuses what git refuses', () => {
    for (const ref of [
      '--upload-pack=evil',
      'refs/heads/../../etc',
      'refs/heads/main@{1}',
      'refs/heads/a b',
      'refs/heads/a~1',
      'refs/heads/a^',
      'refs/heads/a:b',
      'refs/heads/a?',
      'refs/heads/a*',
      'refs/heads/a[',
      'refs/heads/a\\b',
      'refs/heads/.hidden',
      'refs/heads/x.lock',
      'refs/heads/trailing/',
      'refs/heads/dot.',
      'refs/heads//double',
      'refs/heads/bell\u0007',
      'HEAD',
      'main',
    ])
      expect(isValidRefName(ref), ref).toBe(false)
  })

  test('reports every line it could not read, so the gate can refuse the push', () => {
    const { updates, unreadable } = parseRefLines([
      `${A} ${B} refs/heads/main`,
      `${A} ${B} refs/heads/a b`,
      'garbage',
      `${ZERO_SHA} ${ZERO_SHA} refs/heads/nothing`,
      '',
    ].join('\n'))

    expect(updates.map(update => update.ref)).toEqual(['refs/heads/main'])
    expect(unreadable).toHaveLength(3)
  })
})

describe('branch rules a direct push used to skip', () => {
  const update = (ref: string, before = A, after = B) => parseRefUpdate(`${before} ${after} ${ref}`)!
  const writer = { userId: 1, handle: 'ada', isAdmin: false, teams: [] }
  const admin = { ...writer, isAdmin: true }

  test('a branch that requires approvals takes no direct push', () => {
    const rules = [{ pattern: 'main', required_approvals: 1 }]
    const decision = allowsUpdate(rules, update('refs/heads/main'), false, writer)

    expect(decision.ok).toBe(false)
    expect(decision.reason).toContain('pull request')
    // Another branch is where the change goes instead.
    expect(allowsUpdate(rules, update('refs/heads/feature'), false, writer).ok).toBe(true)
  })

  test('nor does one that requires checks, including a value that does not parse', () => {
    expect(allowsUpdate([{ pattern: 'main', required_checks: '["ci"]' }], update('refs/heads/main'), false, writer).ok).toBe(false)
    expect(allowsUpdate([{ pattern: 'main', required_checks: 'ci,' }], update('refs/heads/main'), false, writer).ok).toBe(false)
    expect(allowsUpdate([{ pattern: 'main', required_checks: '[]' }], update('refs/heads/main'), false, writer).ok).toBe(true)
  })

  test('creating the branch is the same door, except into an empty repository', () => {
    const rules = [{ pattern: 'release/*', required_approvals: 2 }]
    const created = update('refs/heads/release/1', ZERO_SHA, B)

    expect(allowsUpdate(rules, created, false, writer).ok).toBe(false)
    expect(allowsUpdate(rules, created, false, writer, { initialPush: true }).ok).toBe(true)
  })

  test('an administrator passes only where every rule lifts enforce_admins', () => {
    expect(allowsUpdate([{ pattern: 'main', required_approvals: 1 }], update('refs/heads/main'), false, admin).ok).toBe(false)
    expect(allowsUpdate([{ pattern: 'main', required_approvals: 1, enforce_admins: false }], update('refs/heads/main'), false, admin).ok).toBe(true)
  })

  test('linear history refuses a merge commit, and refuses when git could not say', () => {
    const rules = [{ pattern: 'main', require_linear_history: 1 }]

    expect(allowsUpdate(rules, update('refs/heads/main'), false, writer, { introducesMerge: false }).ok).toBe(true)
    expect(allowsUpdate(rules, update('refs/heads/main'), false, writer, { introducesMerge: true }).reason).toContain('merge commit')
    expect(allowsUpdate(rules, update('refs/heads/main'), false, writer, { introducesMerge: null }).ok).toBe(false)
    expect(allowsUpdate(rules, update('refs/heads/main'), false, writer).ok).toBe(false)
  })

  test('an ancestry git could not answer is refused with that reason, not called a force push', () => {
    const rules = [{ pattern: 'main' }]
    const decided = decidePush(rules, [{ update: update('refs/heads/main'), isForced: null }])

    expect(decided.ok).toBe(false)
    expect(decided.refused[0]!.reason).toContain('could not confirm')
    expect(decided.refused[0]!.reason).not.toContain('force pushed')
    // Where force pushes are allowed, the question does not matter.
    expect(allowsUpdate([{ pattern: 'main', allow_force_push: true }], update('refs/heads/main'), null, writer).ok).toBe(true)
  })
})

describe('request bodies', () => {
  test('a gzip body that decodes past the bound fails at the bound', async () => {
    const bomb = gzipSync(new Uint8Array(8 * 1024 * 1024))
    const request = new Request('http://localhost/', { method: 'POST', body: bomb, headers: { 'Content-Encoding': 'gzip' } })
    const body = gitRequestBody(request, { maxDecodedBytes: 1024 * 1024 })!

    let caught: unknown = null
    try {
      await new Response(body).arrayBuffer()
    }
    catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(GitRequestBodyTooLarge)
  })

  test('the default bound applies when a caller names none', async () => {
    // 80 MiB of zeros is about 80 KiB on the wire.
    const bomb = gzipSync(new Uint8Array(80 * 1024 * 1024))
    const request = new Request('http://localhost/', { method: 'POST', body: bomb, headers: { 'Content-Encoding': 'gzip' } })

    let caught: unknown = null
    try {
      await new Response(gitRequestBody(request)!).arrayBuffer()
    }
    catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(GitRequestBodyTooLarge)
  })

  test('a small body is read whole, and a large one is handed back intact', async () => {
    const small = await peekGitRequestBody(new Response(new Uint8Array([1, 2, 3])).body!, 16)
    expect('whole' in small && [...small.whole]).toEqual([1, 2, 3])

    const bytes = new Uint8Array(64 * 1024).map((_, i) => i % 251)
    const large = await peekGitRequestBody(new Response(bytes).body!, 1024)
    expect('stream' in large).toBe(true)
    const replayed = new Uint8Array(await new Response((large as { stream: ReadableStream }).stream).arrayBuffer())
    expect(replayed).toEqual(bytes)
  })
})

describe('deploy keys', () => {
  test('a writable deploy key cannot push into an archived repository', () => {
    const key = { id: 1, repositoryId: 7, canWrite: true }

    expect(deployKeyMay(key, 7, 'receive-pack', { is_archived: 1 })).toBe(false)
    expect(deployKeyMay(key, 7, 'receive-pack', { is_archived: true })).toBe(false)
    expect(deployKeyMay(key, 7, 'upload-pack', { is_archived: 1 })).toBe(true)
    expect(deployKeyMay(key, 7, 'receive-pack', { is_archived: 0 })).toBe(true)
  })
})

describe('the pre-receive hook, when the gate cannot answer yes', () => {
  /**
   * Run the generated hook against a stand-in gate. `off` WAL throughout: the
   * required mode always refused these, and the point is that the ordinary
   * mode now does too.
   */
  async function run(url: string, env: Record<string, string> = {}): Promise<{ code: number, stderr: string }> {
    const directory = mkdtempSync(join(tmpdir(), 'reviewos-gate-hook-'))
    try {
      const file = join(directory, 'pre-receive')
      writeFileSync(file, preReceiveScript(url))
      chmodSync(file, 0o755)
      const child = Bun.spawn([file], {
        cwd: directory,
        stdin: Buffer.from(`${A} ${B} refs/heads/main\n`),
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          ...process.env,
          GIT_WAL: 'off',
          GIT_HOOK_SECRET: 'a-secret-that-is-long-enough',
          PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
          ...env,
        },
      })
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
      return { code, stderr }
    }
    finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }

  test('refuses on a 404, an error, an unconfirmed answer and an unreachable gate; allows only a yes', async () => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        const path = new URL(request.url).pathname
        if (path === '/allow')
          return Response.json({ ok: true })
        if (path === '/missing')
          return new Response('Not found', { status: 404 })
        if (path === '/error')
          return new Response('unavailable', { status: 503 })
        if (path === '/malformed')
          return new Response('not json')
        return Response.json({})
      },
    })

    try {
      const base = `http://127.0.0.1:${server.port}`
      expect((await run(`${base}/allow`)).code).toBe(0)

      for (const url of [`${base}/missing`, `${base}/error`, `${base}/malformed`, `${base}/unconfirmed`, 'http://127.0.0.1:1/pre']) {
        const result = await run(url)
        expect(result.code, `${url}: ${result.stderr}`).toBe(1)
        expect(result.stderr).toContain('refused by the forge')
      }
    }
    finally {
      server.stop(true)
    }
  }, 30_000)

  test('refuses without a secret, and says so', async () => {
    const result = await run('http://127.0.0.1:1/pre', { GIT_HOOK_SECRET: '' })

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('GIT_HOOK_SECRET')
  })
})
