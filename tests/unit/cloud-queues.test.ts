// Every queue a job uses has a worker on the box, and that worker can start.
//
// This is the test for the failure that took the mirrors down, and the reason
// it is worth a test is that the failure is *invisible*. A queue nothing works
// is not an error: nothing is logged, the queue depth for that name climbs, and
// the feature behind it stops happening.
//
// It has now failed twice, differently.
//
// The first time there were no workers at all. `scheduler: true` was set, so
// `MirrorSweepJob` was enqueued on the `mirrors` queue every five minutes - and
// nothing ever ran it, so no `MirrorSyncJob` was ever created and every mirror
// on the instance froze with a clean record.
//
// The second time there were seven, declared through ts-cloud's `queues`, and
// every one of them was dead. The Stacks driver writes their `ExecStart` as
// `bun <release>/storage/framework/core/buddy/src/cli.ts queue:work`, and this
// application has no vendored `storage/framework/core` - so all seven crash-
// looped on `Module not found` at five-second intervals for as long as they
// existed, while `systemctl` reported them `activating (auto-restart)` and
// `/api/health` reported the queue fine. A queue nothing fills has no depth.
//
// So both halves are checked here: that the queues are covered, and that the
// command doing the covering names a file this repository actually ships.

import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tsCloud } from '../../config/cloud'
import { DELETED_DIRECTORY } from '../../app/Actions/Repo/settings'

const JOBS = join(import.meta.dir, '../../app/Jobs')
const ROOT = join(import.meta.dir, '../..')

/** The queue each job declares, out of the source rather than by importing it. */
function queuesJobsUse(): Map<string, string[]> {
  const found = new Map<string, string[]>()

  for (const file of readdirSync(JOBS).filter(name => name.endsWith('.ts'))) {
    const source = readFileSync(join(JOBS, file), 'utf8')
    const declared = /^\s*queue:\s*'([^']+)'/m.exec(source)

    // A job with no `queue` runs on `default`, which is the framework's own
    // fallback and is named in the list like any other.
    const queue = declared?.[1] ?? 'default'

    found.set(queue, [...(found.get(queue) ?? []), file.replace('.ts', '')])
  }

  return found
}

/** The commands this site keeps alive as queue workers. */
function workerCommands(): string[] {
  const site = (tsCloud as any)?.sites?.reviewos

  return ((site?.daemons ?? []) as Array<{ command?: string }>)
    .map(daemon => String(daemon?.command ?? ''))
    .filter(command => /queue:work|stacks-queue-worker\.js/.test(command))
}

/**
 * The queues those workers name.
 *
 * A worker with no `--queue` covers everything: with the flag absent, the
 * processor reads the distinct queues out of the jobs table and works all of
 * them, re-reading every ten seconds. The general worker explicitly names
 * its queues here so heavy transfers cannot share its process.
 */
function queuesWithWorkers(): string[] | null {
  const named: string[] = []

  for (const command of workerCommands()) {
    const flags = [...command.matchAll(/--queue[= ]([^\s]+)/g)].map(([, queue]) => queue)

    if (flags.length === 0)
      return null

    named.push(...flags.flatMap(flag => String(flag).split(',')))
  }

  return named
}

describe('the queue workers on the box', () => {
  test('keeps Git mirror fetches moving independently of a large metadata batch', () => {
    expect(workerCommands().some(command => /--queue=mirrors-code(?:\s|$)/.test(command))).toBe(true)
    const interactive = workerCommands().find(command => /--queue=default(?:,|\s|$)/.test(command))
    expect(interactive).toBeDefined()
    for (const queue of ['storage', 'repository-snapshots', 'mirrors-code']) {
      expect(interactive).not.toContain(queue)
      expect(workerCommands().some(command => command.includes(`--queue=${queue} `))).toBe(true)
    }
  })

  test('are declared at all', () => {
    // The state this test was written for: none, while `scheduler: true`
    // enqueued work every five minutes that nothing could pick up.
    expect(workerCommands().length).toBeGreaterThan(0)
  })

  test('cover every queue a job actually uses', () => {
    const workers = queuesWithWorkers()

    // No `--queue` anywhere: every queue is covered by construction, including
    // ones added after this test was last read.
    if (workers === null)
      return

    const covered = new Set(workers)
    const uncovered: string[] = []

    for (const [queue, jobs] of queuesJobsUse()) {
      if (!covered.has(queue))
        uncovered.push(`${queue} (${jobs.sort().join(', ')})`)
    }

    // Named rather than counted: "2 queues are unworked" sends somebody to
    // diff two lists by hand, and the names say what stopped working.
    expect(uncovered.sort()).toEqual([])
    expect(workers.length).toBe(new Set(workers).size)
  })

  test('name no queue that nothing dispatches to', () => {
    // A worker for a queue no job uses is a process doing nothing, and more
    // usefully it is a sign the queue was renamed and half the rename landed.
    const workers = queuesWithWorkers()

    if (workers === null)
      return

    const used = new Set(queuesJobsUse().keys())

    expect(workers.filter(queue => !used.has(queue)).sort()).toEqual([])
  })

  test('run a CLI that exists in this repository', () => {
    // The second failure, and the one that cost a week of mirrors: a unit whose
    // ExecStart named `storage/framework/core/buddy/src/cli.ts`, which this
    // layout does not have. The path is checked here rather than trusted,
    // because on the box the only evidence is a journal line every five
    // seconds in a unit nobody is looking at.
    const missing: string[] = []

    for (const command of workerCommands()) {
      const entry = /\bbun\s+(\S+\.(?:ts|js))\b/.exec(command)?.[1]

      if (!entry || !existsSync(join(ROOT, entry)))
        missing.push(command)
    }

    expect(missing).toEqual([])
  })
})

describe('the private mirror credential on the box', () => {
  test('points both sites at the dedicated search instance with the same credential', () => {
    const sites = (tsCloud as any).sites
    /*
     * 8108, where the box's own `ts-cloud-typesense.service` listens. It was
     * 8208 while this instance ran a node of its own; that node is gone, and
     * nothing on the box answers there. 8208 is still the port in development
     * (`config/deps.ts`), where every project asks pantry for 8108.
     */
    expect(sites.reviewos.env.TYPESENSE_PORT).toBe('8108')
    expect(sites.api.env.TYPESENSE_PORT).toBe(sites.reviewos.env.TYPESENSE_PORT)
    expect(sites.reviewos.env.TYPESENSE_HOST).toBe('127.0.0.1')
    expect(sites.api.env.TYPESENSE_HOST).toBe(sites.reviewos.env.TYPESENSE_HOST)
    expect(typeof sites.reviewos.env.TYPESENSE_API_KEY).toBe('string')
    expect(sites.api.env.TYPESENSE_API_KEY).toBe(sites.reviewos.env.TYPESENSE_API_KEY)
  })

  test('reaches the API that reports runs as well as the worker that fetches commits', () => {
    const sites = (tsCloud as any).sites
    const workerToken = sites.reviewos.env.MIRROR_TOKEN_STACKS
    expect(typeof workerToken).toBe('string')
    expect(sites.api.env.MIRROR_TOKEN_STACKS).toBe(workerToken)
  })
})

describe('the scheduler on the box', () => {
  test('is enabled, because nothing else fires the sweep', () => {
    // A worker processes what is enqueued. Without this, nothing enqueues -
    // and the symptom is an empty queue, which is what a healthy instance
    // looks like. See `app/Ops/health.ts`.
    expect((tsCloud as any)?.sites?.reviewos?.scheduler).toBe(true)
  })
})

/**
 * The instance's own address, in the environment of both processes.
 *
 * It was in neither. Both ran on whatever `.env` shipped - `reviewos.localhost`
 * - so everything derived from it was wrong in a way only somebody outside the
 * box could see: the clone box offered visitors a URL pointing at their own
 * machine, notification emails linked to a host that does not resolve, and a
 * passkey would have been registered against the wrong relying party. Nothing
 * about it is visible from inside, which is why it is asserted here.
 */
/**
 * Storage that outlives a release.
 *
 * A release directory is replaced on every deploy. Bare repositories are not
 * disposable, and neither are the ones somebody deleted: `DELETED_DIRECTORY`
 * is where a delete moves a repository so that "I deleted the wrong one" stays
 * a `mv` rather than a restore from backup, and it was landing inside the
 * release - true until the next deploy, and then quietly not.
 */
describe('the storage that outlives a release', () => {
  const sites = (tsCloud as any)?.sites ?? {}

  test('links both repository directories out of the release', () => {
    for (const name of ['reviewos', 'api']) {
      const steps: string[] = sites[name]?.preStart ?? []
      const joined = steps.join('\n')

      expect(joined).toContain('storage/repos')
      expect(joined).toContain('storage/repos-deleted')
    }
  })

  test('and the name it links is the one the code actually writes to', () => {
    // A link named something else is a directory nothing uses, and the delete
    // would go on writing into the release with nobody the wiser.
    const steps: string[] = sites.reviewos?.preStart ?? []

    expect(steps.join('\n')).toContain(DELETED_DIRECTORY)
  })
})

/**
 * A ceiling that is reached, not only approached.
 *
 * `MemoryHigh` is soft: the kernel reclaims the cgroup and the process stays
 * "active (running)" while it answers nothing. `Restart=always` is on the unit
 * and never fires, because a throttled process does not exit. The site was
 * down twice that way, for hours, with systemd reporting it healthy.
 */
describe('the page process has somewhere to fall over', () => {
  const site = (tsCloud as any)?.sites?.reviewos ?? {}

  test('is killed at a hard ceiling rather than throttled forever', () => {
    expect(site.memoryMax).toBeTruthy()
  })

  test('and starts reclaiming before it gets there', () => {
    // A `memoryHigh` at or above `memoryMax` is a soft limit that never
    // applies: the kill happens first and the garbage collector is never given
    // the pressure that might have avoided it.
    const bytes = (value: string) => Number(String(value).replace(/[^0-9.]/g, '')) * (/G/i.test(String(value)) ? 1024 : 1)

    expect(bytes(site.memoryHigh)).toBeLessThan(bytes(site.memoryMax))
  })
})

describe('the address the box answers at', () => {
  const sites = (tsCloud as any)?.sites ?? {}

  test('is in the environment of every server process', () => {
    for (const name of ['reviewos', 'api']) {
      const url = String(sites[name]?.env?.APP_URL ?? '')

      expect(url).toStartWith('https://')
      expect(url).toContain(String(sites[name]?.domain ?? 'reviewos.org'))
    }
  })

  test('and carries its scheme, because a consumer joins it to a path', () => {
    // `SendNotificationJob` builds `${APP_URL}${path}` directly, so a bare host
    // produces `reviewos.org/pulls/1`, which is not a link. Every consumer that
    // accepts a bare host accepts a full URL; the reverse is not true.
    for (const name of ['reviewos', 'api'])
      expect(() => new URL(String(sites[name]?.env?.APP_URL ?? ''))).not.toThrow()
  })

  test('and the two processes cannot disagree about it', () => {
    expect(sites.reviewos?.env?.APP_URL).toBe(sites.api?.env?.APP_URL)
  })
})
