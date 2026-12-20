/**
 * The hooks every repository runs, and how they reach the application.
 *
 * One shared directory, pointed at by `core.hooksPath` on each repository,
 * rather than a copy of the script inside every `.git/hooks`. Copies drift: an
 * instance that has been running for a year would have as many versions of the
 * hook as it has had upgrades, and the ones that never got rewritten would be
 * the repositories nobody pushes to - which is exactly where a silent failure
 * goes unnoticed longest.
 *
 * ## Why a hook rather than watching the refs
 *
 * The application spawns `git receive-pack` itself, so it could snapshot the
 * refs before and after and diff them. That is simpler and it is wrong in two
 * ways that matter: two pushes to one repository interleave, and the answer
 * only exists for pushes that arrive over HTTP. A hook is handed the exact
 * updates by git, and it fires for a push over SSH and for one made on the
 * server by hand.
 *
 * ## Why the hook is trusted, and how far
 *
 * It posts to the application over HTTP with a shared secret, which means the
 * endpoint is reachable by anything that learns the secret. So the secret gets
 * it *heard*, and nothing more: every ref line is re-parsed and shape-checked
 * (`./push.ts`), the repository is looked up by its path on disk rather than
 * taken from the request, and the work happens against what git says the
 * repository now contains rather than against what the request claimed.
 */

import { db } from '@stacksjs/database'
import { chmod, mkdir, realpath, writeFile } from 'node:fs/promises'
import { join, relative as pathRelative, resolve } from 'node:path'
import { derivedHookSecret, runGit } from './git'
import { findRepositoryByPath } from './access'
import { repositoryPath, REPOSITORY_ROOT } from './storage'

/** Where the shared hooks live, relative to the project. */
export const HOOK_DIRECTORY = 'storage/git-hooks'

/** The environment variable both halves read the shared secret from. */
export const HOOK_SECRET_ENV = 'GIT_HOOK_SECRET'

// A callback needs only Bun's built-ins; application preloads belong to the
// web process, not to each pre-receive and post-receive invocation.
const HOOK_RUNTIME = '#!/usr/bin/env -S bun --config=/dev/null'

/**
 * A stored `disk_path` as an absolute path, and as the relative form.
 *
 * Rows carry both shapes. The column is documented as relative to the
 * repository root, and most rows are, but some were written absolute - so a
 * lookup that assumes either one silently misses the other half of the table.
 * Both are derived here, once, rather than at each of the three call sites that
 * would otherwise each get it slightly wrong.
 */
export function repositoryPaths(diskPath: string, root = 'storage/repos'): { absolute: string, relative: string } {
  const trimmed = String(diskPath ?? '').replace(/\/+$/, '')
  const marker = `${root}/`
  const relative = trimmed.includes(marker) ? trimmed.slice(trimmed.lastIndexOf(marker) + marker.length) : trimmed

  return {
    absolute: trimmed.startsWith('/') ? trimmed : resolve(process.cwd(), root, relative),
    relative,
  }
}

/**
 * The repository a hook ran in.
 *
 * Both endpoints and the job resolve a `GIT_DIR` to a row, and all three have
 * to do it the same way or they disagree about which repository a push touched
 * - which is exactly what happened: the gate looked up only the relative path
 * and so allowed every push into a repository whose row stores an absolute one,
 * including the ones a branch rule was supposed to refuse.
 *
 * A row can name a retired release, so the live filesystem identity and owner
 * binding are authoritative; stored deployment paths do not participate.
 */
/** Resolve aliases to the live repository root before deriving its owner/name. */
export async function canonicalRepositoryIdentity(gitDir: string, root = REPOSITORY_ROOT): Promise<{ owner: string, name: string } | null> {
  try {
    const [physicalRoot, physicalDirectory] = await Promise.all([realpath(root), realpath(repositoryPaths(gitDir, root).absolute)])
    const parts = pathRelative(physicalRoot, physicalDirectory).split('/')
    if (parts.length !== 2 || !parts[1]?.endsWith('.git')) return null
    const owner = parts[0]!; const name = parts[1].slice(0, -4)
    const located = repositoryPath(owner, name, physicalRoot)
    return located.ok && located.path === physicalDirectory ? { owner, name } : null
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) return null
    throw error
  }
}

export async function repositoryByGitDir(gitDir: string): Promise<any | null> {
  const identity = await canonicalRepositoryIdentity(gitDir)
  if (!identity) return null
  const found = await findRepositoryByPath(identity.owner, identity.name)
  return found ? await db.selectFrom('repositories').selectAll().where('id', '=', found.id).executeTakeFirst() ?? null : null
}

/** Where the hooks post. Root-mounted, like the wire protocol they follow. */
export const HOOK_ENDPOINT = '/internal/git/post-receive'
export const GATE_ENDPOINT = '/internal/git/pre-receive'

/**
 * The secret, or null when the instance has not been given one.
 *
 * Null disables the endpoint rather than defaulting to something: a default
 * shared secret is a published shared secret, and this endpoint turns a request
 * into a job that reads a repository.
 */
export function hookSecret(): string | null {
  const value = String(process.env[HOOK_SECRET_ENV] ?? '').trim()

  // A value somebody set is theirs, too short included: deriving one over it
  // would hide the mistake behind a credential they never chose.
  if (value)
    return value.length >= 16 ? value : null

  return derivedHookSecret() || null
}

/**
 * Where the application answers, as the hook will see it.
 *
 * The hook runs on the same machine, so this is a loopback address by default
 * rather than the public URL: a push should not depend on the instance being
 * able to resolve and reach its own hostname from the inside, which is exactly
 * the thing that breaks behind a load balancer.
 */
export function hookUrl(endpoint: string = HOOK_ENDPOINT): string {
  const base = String(process.env.GIT_HOOK_URL ?? '').trim()
  if (base)
    return base.replace(/\/+$/, '') + endpoint

  const port = String(process.env.PORT ?? process.env.APP_PORT ?? '3000').trim()

  return `http://127.0.0.1:${port}${endpoint}`
}

/**
 * The post-receive script.
 *
 * Written in Bun rather than as a shell script with `curl`, because Bun is the
 * one runtime this application is guaranteed to have and `curl` is not
 * installed everywhere. It is generated rather than committed as a file so the
 * URL and the directory cannot drift from what the application believes.
 *
 * The script does as little as possible and never fails the push. A push that
 * git accepted has landed: the commits are on disk, and refusing to exit zero
 * afterwards would print an alarming error about work that succeeded. If the
 * application is down, the refs are still right and the consequence is a
 * missing timeline entry - so the failure is reported on stderr, where git
 * shows it to the pusher, and the hook exits zero anyway.
 */
export function postReceiveScript(url: string): string {
  return `${HOOK_RUNTIME}
// Generated by app/Actions/Git/hooks.ts. Do not edit: it is rewritten on every
// repository creation and by \`buddy git:hooks\`.
//
// Reads git's ref updates on stdin and posts them to the application. Never
// fails the push: git has already accepted the commits by the time this runs,
// and exiting non-zero would print an error about work that succeeded.

const chunks = []
for await (const chunk of Bun.stdin.stream()) chunks.push(chunk)
const body = Buffer.concat(chunks).toString('utf8')

// Which repository this is. git sets \`GIT_DIR\` to \`.\` and chdirs into the
// repository before running a hook, so the variable on its own is useless and
// has to be resolved against the working directory - a bare \`.\` reaches the
// application as a path that matches no repository at all, and the push is
// recorded against nothing while every part of it reports success.
//
// The application still resolves this to a row itself rather than trusting a
// name in the request.
const gitDir = require('node:path').resolve(process.cwd(), process.env.GIT_DIR ?? '.')

try {
  const response = await fetch(${JSON.stringify(url)}, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Git-Hook-Secret': process.env.${HOOK_SECRET_ENV} ?? '',
    },
    body: JSON.stringify({ gitDir, updates: body }),
    signal: AbortSignal.timeout(5000),
  })

  if (!response.ok) {
    console.error(\`push recorded on disk, but the forge answered \${response.status}\`)
  }
  else {
    // Anything the forge noticed about this push - a stack it spotted, a
    // suggestion to act on - arrives as sentences, printed where git relays
    // them to the pusher. Stderr on purpose: git forwards a hook's stderr as
    // "remote:" lines, and stdout is not shown for post-receive.
    const report = await response.json().catch(() => null)
    for (const line of Array.isArray(report?.messages) ? report.messages : [])
      console.error(String(line))
  }
}
catch (error) {
  console.error(\`push recorded on disk, but the forge could not be reached: \${error}\`)
}
`
}

/**
 * How long the pre-receive hook waits for the gate, when the log is not
 * required.
 *
 * Longer than the gate's own check budget (`GATE_CHECK_BUDGET_MS` in
 * `routes/git.ts`), so the gate answers with a reason before this gives up.
 * Required WAL waits longer still, for its recovery bundle to reach storage.
 */
export const GATE_HOOK_TIMEOUT_MS = 60_000

/**
 * The pre-receive script: the one that can still say no.
 *
 * Everything about it is the opposite of `post-receive`. It runs *before* git
 * writes anything, and a non-zero exit refuses the whole push.
 *
 * **Anything short of an explicit yes refuses.** An unreachable application,
 * a timeout, a 404 from a gate with no secret configured, an answer that is
 * not the expected JSON: all of them refuse, with a line saying which. This
 * used to allow in every one of those cases, on the reasoning that branch
 * protection is a guard rail rather than a boundary - but the gate is also
 * where secret scanning, malware scanning and push restrictions happen, and
 * an outage, a misconfiguration, or a push slow enough to time out the scan
 * waved all of them through at once. A forge that refuses pushes while its
 * web process restarts is visibly broken for a minute; one that accepts
 * whatever arrives during that minute is quietly broken for good.
 */
export function preReceiveScript(url: string): string {
  return `${HOOK_RUNTIME}
// Generated by app/Actions/Git/hooks.ts. Do not edit: it is rewritten on every
// repository creation and by \`buddy git:hooks\`.
//
// Asks the application whether this push may land. A non-zero exit refuses the
// whole push, and anything short of an explicit yes refuses it: a gate that
// could not be asked has not checked anything.
const requiredWal = process.env.GIT_WAL === 'required'

const refuse = (reason) => {
  console.error(reason)
  console.error('')
  console.error('This push was refused by the forge.')
  process.exit(1)
}

// Without the secret the gate answers 404 to everything, which says nothing
// about this push. Said here, where the operator can read it.
if (String(process.env.${HOOK_SECRET_ENV} ?? '').trim().length < 16)
  refuse('The forge has no ${HOOK_SECRET_ENV} configured, so it cannot check pushes. An administrator needs to set it and run \`buddy git:hooks\`. Nothing was changed.')

const chunks = []
for await (const chunk of Bun.stdin.stream()) chunks.push(chunk)
const body = Buffer.concat(chunks).toString('utf8')

const gitDir = require('node:path').resolve(process.cwd(), process.env.GIT_DIR ?? '.')

const pushOptions = []
for (let i = 0; i < Number(process.env.GIT_PUSH_OPTION_COUNT ?? 0); i++)
  pushOptions.push(process.env['GIT_PUSH_OPTION_' + i] ?? '')

try {
  const response = await fetch(${JSON.stringify(url)}, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Git-Hook-Secret': process.env.${HOOK_SECRET_ENV} ?? '',
    },
    // The quarantine. While pre-receive runs, git has written the incoming
    // objects into a temporary directory and has not linked them into the
    // repository, and it says where through these two variables - which belong
    // to this process alone. The application is a different process, so without
    // forwarding them it cannot read a single byte of what is being pushed: a
    // scanner built on that finds nothing, reports every push clean, and looks
    // like it is working.
    body: JSON.stringify({
      gitDir,
      updates: body,
      quarantine: {
        GIT_OBJECT_DIRECTORY: process.env.GIT_OBJECT_DIRECTORY,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
      },
      // Push options, which is how somebody overrides a finding:
      //
      //   git push -o secret-scan=bypass -o reason="fixture, not a real key"
      //
      // git passes them one variable per option, and only when the repository
      // has \`receive.advertisePushOptions\` on - which \`buddy git:hooks\` sets.
      pushOptions,
      // Who is pushing, over a transport that has no Authorization header to
      // read it from. The SSH daemon sets this when it spawns receive-pack, and
      // it is trusted for exactly the same reason the rest of this body is: the
      // request carries the hook secret, so it came from a hook this instance
      // wrote and started.
      actorId: process.env.REVIEWOS_ACTOR_ID || null,
    }),
    // Longer than the gate's own budget, so the gate answers with a reason
    // before this gives up.
    signal: AbortSignal.timeout(requiredWal ? 10 * 60_000 : ${GATE_HOOK_TIMEOUT_MS}),
  })

  if (!response.ok) throw new Error(\`the forge answered \${response.status}\`)

  const decision = await response.json()
  if (decision?.ok === true) process.exit(0)
  if (decision?.ok !== false) throw new Error('the forge did not confirm the push')

  for (const refusal of decision.refused ?? [])
    console.error(refusal.reason)

  console.error('')
  console.error('This push was refused by the forge.')
  process.exit(1)
}
catch (error) {
  if (requiredWal)
    refuse('This push requires a durable recovery record, but the forge could not confirm it. Nothing was accepted; try again.')

  refuse(\`The forge could not check this push (\${error?.name === 'TimeoutError' ? 'it did not answer in time' : String(error?.message ?? error)}). Nothing was changed; try again.\`)
}
`
}

/**
 * Write the shared hooks directory.
 *
 * Idempotent, and safe to run on every boot: the scripts are generated from the
 * current configuration, so an instance whose URL changed gets correct hooks
 * without anybody remembering to regenerate them.
 */
export async function installHooks(root = HOOK_DIRECTORY): Promise<{ ok: boolean, path: string, error?: string }> {
  const directory = resolve(process.cwd(), root)

  try {
    await mkdir(directory, { recursive: true })

    const scripts: Array<[string, string]> = [
      ['post-receive', postReceiveScript(hookUrl(HOOK_ENDPOINT))],
      ['pre-receive', preReceiveScript(hookUrl(GATE_ENDPOINT))],
    ]

    for (const [name, contents] of scripts) {
      const script = join(directory, name)
      await writeFile(script, contents, 'utf8')
      // git will not run a hook it cannot execute, and says nothing at all
      // when it skips one.
      await chmod(script, 0o755)
    }

    return { ok: true, path: directory }
  }
  catch (error) {
    return { ok: false, path: directory, error: String(error) }
  }
}

/**
 * Point one repository at the shared hooks.
 *
 * An absolute path, because git resolves `core.hooksPath` relative to the
 * repository rather than to the working directory of whatever set it.
 */
export async function useSharedHooks(repositoryPath: string, root = HOOK_DIRECTORY): Promise<boolean> {
  const directory = resolve(process.cwd(), root)
  const result = await runGit(repositoryPath, ['config', 'core.hooksPath', directory])

  // Push options are how somebody bypasses a push-protection finding, and git
  // does not send them at all unless the receiving repository advertises that
  // it accepts them. Without this the bypass silently does nothing: the option
  // is accepted by the client, never transmitted, and the push is refused again
  // with no explanation of why the documented escape did not work.
  await runGit(repositoryPath, ['config', 'receive.advertisePushOptions', 'true'])

  return result.ok
}
