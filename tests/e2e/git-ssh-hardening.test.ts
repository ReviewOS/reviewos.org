// Two ways an SSH session got further than it should have.
//
// A deploy key never reaches `mayUseService`, which is where an archived
// repository refuses a push, so a writable key pushed into an archived
// repository as if nothing had changed. And a session that went quiet held its
// transfer slot for as long as the client kept the channel open, which is a
// way to take every slot the instance has with a handful of idle connections.
//
// The same setup as `git-ssh.test.ts`, cut down to what these two need.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { removeRepositoryDirectory, removeRepositoryOwnerDirectory } from '../helpers/repositoryDirectory'

const created = { userId: 0, repositoryId: 0, handle: '', name: '', diskPath: '', temp: '' }

let port = 0
let available = false
let server: { stop: () => void } | null = null
let ownerKey = ''
let deployKey = ''
let db: any = null

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

/** Isolated from the developer's own ssh configuration; see `git-ssh.test.ts`. */
function sshOptions(key: string): string[] {
  return [
    '-F', '/dev/null',
    '-i', key,
    '-o', 'IdentitiesOnly=yes',
    '-o', 'IdentityAgent=none',
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null',
    '-o', 'BatchMode=yes',
    '-o', 'LogLevel=ERROR',
  ]
}

async function git(cwd: string, key: string, ...args: string[]): Promise<{ ok: boolean, stdout: string, stderr: string }> {
  const child = Bun.spawn(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'E2E',
      GIT_AUTHOR_EMAIL: 'e2e@example.com',
      GIT_COMMITTER_NAME: 'E2E',
      GIT_COMMITTER_EMAIL: 'e2e@example.com',
      GIT_TERMINAL_PROMPT: '0',
      GIT_SSH_COMMAND: ['ssh', ...sshOptions(key)].join(' '),
    },
  })

  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])

  return { ok: code === 0, stdout, stderr }
}

beforeAll(async () => {
  created.temp = mkdtempSync(join(tmpdir(), 'reviewos-ssh-hardening-'))

  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    await injectGlobalAutoImports()
    db = (globalThis as any).db
    await db.selectFrom('users').select(['id']).limit(1).execute()

    const { repositoryPath } = await import('../../app/Actions/Git/storage')
    const { initBare } = await import('../../app/Actions/Git/git')
    const { generateHostKey, fingerprintOf } = await import('@stacksjs/ts-ssh')

    created.handle = unique('sshh')
    created.name = unique('repo')

    const user: any = await db.insertInto('users')
      .values({ name: 'SSH owner', email: `${created.handle}@example.com`, handle: created.handle, password: 'x' })
      .returning(['id'])
      .executeTakeFirst()
    created.userId = Number(user?.id)

    const owned = generateHostKey('owner@test')
    ownerKey = join(created.temp, 'id_owner')
    writeFileSync(ownerKey, owned.openssh)
    chmodSync(ownerKey, 0o600)

    await db.insertInto('ssh_keys').values({
      user_id: created.userId,
      title: 'owner key',
      key_type: 'ssh-ed25519',
      public_key: owned.publicLine.trim(),
      fingerprint: fingerprintOf(owned.key.publicKey),
    }).execute()

    const resolved = repositoryPath(created.handle, created.name)
    created.diskPath = resolved.path!

    const repository: any = await db.insertInto('repositories')
      .values({
        owner_type: 'user',
        owner_id: created.userId,
        name: created.name,
        description: 'archived, with a writable deploy key',
        visibility: 'private',
        default_branch: 'main',
        disk_path: resolved.relative!,
        is_archived: true,
      })
      .returning(['id'])
      .executeTakeFirst()
    created.repositoryId = Number(repository?.id)

    const machine = generateHostKey('deployer@test')
    deployKey = join(created.temp, 'id_deploy')
    writeFileSync(deployKey, machine.openssh)
    chmodSync(deployKey, 0o600)

    await db.insertInto('deploy_keys').values({
      repository_id: created.repositoryId,
      title: 'Deployer',
      key_type: 'ssh-ed25519',
      public_key: machine.publicLine.trim(),
      fingerprint: fingerprintOf(machine.key.publicKey),
      can_write: true,
    }).execute()

    mkdirSync(resolve(created.diskPath, '..'), { recursive: true })
    await initBare(created.diskPath, 'main')

    const seed = join(created.temp, 'seed')
    mkdirSync(seed)
    await git(seed, ownerKey, 'init', '--initial-branch=main')
    writeFileSync(join(seed, 'seed.txt'), 'seed\n')
    await git(seed, ownerKey, 'add', '.')
    await git(seed, ownerKey, 'commit', '-m', 'seed')
    await git(seed, ownerKey, 'push', created.diskPath, 'main')

    const { startSshServer } = await import('../../app/Actions/Git/ssh')
    server = startSshServer({ port: 0, hostKeyPath: join(created.temp, 'host_key') })
    port = Number((server as any).port)
    if (!port)
      throw new Error('the ssh daemon did not report a port')

    available = true
  }
  catch (error) {
    console.warn(`[e2e] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 120_000)

afterAll(async () => {
  server?.stop()

  try {
    if (created.repositoryId)
      await db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute()
    if (created.userId)
      await db.deleteFrom('users').where('id', '=', created.userId).execute()
  }
  catch { /* the files still go, below */ }

  if (created.diskPath) {
    removeRepositoryDirectory(created.diskPath)
    try {
      removeRepositoryOwnerDirectory(created.diskPath)
    }
    catch { /* somebody else's repository lives there too */ }
  }

  if (created.temp)
    rmSync(created.temp, { recursive: true, force: true })
})

describe('ssh sessions', () => {
  test('a writable deploy key cannot push into an archived repository', async () => {
    if (!available)
      return

    const url = `ssh://git@127.0.0.1:${port}/${created.handle}/${created.name}.git`
    const work = join(created.temp, 'deploy-work')
    expect((await git(created.temp, deployKey, 'clone', url, work)).ok).toBe(true)

    const landed = (await git(created.temp, deployKey, '--git-dir', created.diskPath, 'rev-parse', 'main')).stdout.trim()

    writeFileSync(join(work, 'late.txt'), 'too late\n')
    await git(work, deployKey, 'add', '.')
    await git(work, deployKey, 'commit', '-m', 'into an archive')

    expect((await git(work, deployKey, 'push', 'origin', 'main')).ok).toBe(false)
    expect((await git(created.temp, deployKey, '--git-dir', created.diskPath, 'rev-parse', 'main')).stdout.trim()).toBe(landed)
  }, 60_000)

  test('a session that goes quiet is closed, and says why', async () => {
    if (!available)
      return

    // Read per session, so setting it here takes effect for the next one.
    const previous = process.env.GIT_SSH_IDLE_TIMEOUT_MS
    process.env.GIT_SSH_IDLE_TIMEOUT_MS = '1500'

    // upload-pack advertises its refs and then waits for the client, which
    // here never says anything and never closes its side.
    const child = Bun.spawn([
      'ssh',
      ...sshOptions(ownerKey),
      '-p', String(port),
      'git@127.0.0.1',
      `git-upload-pack '/${created.handle}/${created.name}.git'`,
    ], { stdout: 'pipe', stderr: 'pipe', stdin: 'pipe' })

    try {
      const outcome = await Promise.race([
        Promise.all([child.exited, new Response(child.stderr).text()]).then(([code, stderr]) => ({ code, stderr })),
        Bun.sleep(15_000).then(() => null),
      ])

      expect(outcome).not.toBeNull()
      expect(outcome!.code).not.toBe(0)
      expect(outcome!.stderr).toContain('idle')
    }
    finally {
      child.kill()
      if (previous === undefined)
        delete process.env.GIT_SSH_IDLE_TIMEOUT_MS
      else
        process.env.GIT_SSH_IDLE_TIMEOUT_MS = previous
    }
  }, 30_000)
})
