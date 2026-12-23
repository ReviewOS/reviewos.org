/**
 * A mirror's credential reaches git, and is not on git's command line.
 *
 * The fetch was handed `https://x-access-token:<token>@host/...` as an
 * argument, so for the length of a fetch - minutes, for a large mirror - the
 * token was in the argument list of `git fetch` and of `git-remote-https`, and
 * `ps` showed it to every account on the machine. Now the credential is lifted
 * out of the URL and given to git through its environment.
 *
 * Against a real smart-HTTP server that demands the token, so "the fetch
 * worked" is evidence the credential arrived, and the server looks at the
 * process list while the fetch is in flight, which is the only place the leak
 * was ever visible.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { authenticatedUrl, credentialedRemote } from '../../app/Actions/Mirror/credentials'
import { fetchMirror } from '../../app/Actions/Mirror/fetch'
import { initBare } from '../../app/Actions/Git/git'
import type { GitHttpServer } from '../helpers/gitHttpServer'
import { serveGitOverHttp } from '../helpers/gitHttpServer'

const token = `mirror-secret-${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString('hex')}`

let root = ''
let server: GitHttpServer
let head = ''

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' })
  if (result.status !== 0)
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)

  return result.stdout
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'reviewos-mirror-credential-'))

  const upstream = join(root, 'served', 'acme', 'private.git')
  mkdirSync(join(root, 'served', 'acme'), { recursive: true })
  git(root, 'init', '-q', '--bare', '--initial-branch=main', upstream)

  const work = join(root, 'work')
  mkdirSync(work)
  git(work, 'init', '-q', '--initial-branch=main')
  writeFileSync(join(work, 'README.md'), 'private\n')
  git(work, 'add', '.')
  git(work, 'commit', '-q', '-m', 'a private commit')
  git(work, 'push', '-q', upstream, 'main')
  head = git(work, 'rev-parse', 'HEAD').trim()

  server = serveGitOverHttp(join(root, 'served'), token)
})

afterAll(() => {
  server?.stop()
  // Only the directory this file made, by the name it made it with.
  if (root)
    rmSync(root, { recursive: true, force: true })
})

describe('fetching a private mirror', () => {
  test('authenticates, and the token is never in the process list', async () => {
    const mirror = join(root, 'mirror.git')
    const created = await initBare(mirror, 'main')
    expect(created.ok).toBe(true)

    // What `MirrorSyncJob` hands over: the URL `authenticatedUrl` built.
    const outcome = await fetchMirror(mirror, authenticatedUrl(`${server.url}/acme/private.git`, token))

    expect(outcome.error).toBeNull()
    expect(outcome.ok).toBe(true)
    expect(outcome.after['refs/heads/main']).toBe(head)

    expect(server.authorized).toBeGreaterThan(0)
    expect(server.leakedToArgv).toBe(false)

    // And nothing was written into the mirror's config either: a token there is
    // a token in every backup.
    const config = await Bun.file(join(mirror, 'config')).text()
    expect(config).not.toContain(token)
  }, 60_000)

  test('never starts git\'s own maintenance, which would run inside the fetch worker', async () => {
    const mirror = join(root, 'maintained.git')
    expect((await initBare(mirror, 'main')).ok).toBe(true)

    // The mirror asks for upkeep after every fetch, so only the fetch itself
    // can be what refuses it.
    git(mirror, 'config', 'maintenance.auto', 'true')
    git(mirror, 'config', 'gc.auto', '1')

    // Every process git starts, written down by git. The worker's environment
    // also turned maintenance off this way, and the credential replaced it.
    const trace = join(root, 'trace.json')
    const inherited: Record<string, string> = {
      GIT_TRACE2_EVENT: trace,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'maintenance.auto',
      GIT_CONFIG_VALUE_0: 'false',
    }
    const before = Object.fromEntries(Object.keys(inherited).map(key => [key, process.env[key]]))
    Object.assign(process.env, inherited)

    try {
      const outcome = await fetchMirror(mirror, authenticatedUrl(`${server.url}/acme/private.git`, token))
      expect(outcome.ok).toBe(true)
      expect(outcome.after['refs/heads/main']).toBe(head)
    }
    finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined)
          delete process.env[key]
        else
          process.env[key] = value
      }
    }

    const started = (await Bun.file(trace).text())
      .split('\n')
      .filter(line => line.includes('"child_start"'))
      .map(line => (JSON.parse(line).argv as string[]).join(' '))

    expect(started.some(command => command.includes('remote-http'))).toBe(true)
    expect(started.filter(command => /\b(?:maintenance|gc|repack)\b/.test(command))).toEqual([])
  }, 60_000)
})

describe('credentialedRemote', () => {
  test('lifts credentials out of the URL into a header scoped to its origin', () => {
    const remote = credentialedRemote('https://x-access-token:ghp_abc@github.com/acme/api.git')

    expect(remote.url).toBe('https://github.com/acme/api.git')
    expect(remote.env.GIT_CONFIG_COUNT).toBe('1')
    expect(remote.env.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraHeader')
    expect(remote.env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Basic ${Buffer.from('x-access-token:ghp_abc').toString('base64')}`)
  })

  test('uses the token with the forge\'s user name when the URL carries none', () => {
    const remote = credentialedRemote('https://gitlab.example.com/acme/api.git', 'glpat-xyz', 'oauth2')

    expect(remote.url).toBe('https://gitlab.example.com/acme/api.git')
    expect(remote.env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Basic ${Buffer.from('oauth2:glpat-xyz').toString('base64')}`)
  })

  test('a public remote, ssh, or a local path gets no environment at all', () => {
    expect(credentialedRemote('https://github.com/acme/api.git')).toEqual({ url: 'https://github.com/acme/api.git', env: {} })
    expect(credentialedRemote('ssh://git@github.com/acme/api.git', 'ghp_abc')).toEqual({ url: 'ssh://git@github.com/acme/api.git', env: {} })
    expect(credentialedRemote('/srv/repos/acme/api.git', 'ghp_abc')).toEqual({ url: '/srv/repos/acme/api.git', env: {} })
  })
})
