import { route } from '@stacksjs/router'
import { basicAuthSecret, findRepositoryByPath, mayUseService, pushActorFor, servablePathFor, tokenFromBasicAuth } from '../app/Actions/Git/access'
import { recordTokenUse } from '../app/Actions/Tokens/authenticate'
import { killGitTree, runGit, serviceArgs, spawnGitLimited } from '../app/Actions/Git/git'
import { cacheStdout, stdoutStream } from '../app/Actions/Git/stream'
import { gitRequestBody, peekGitRequestBody, UnsupportedGitContentEncoding } from '../app/Actions/Git/requestBody'
import { GATE_ENDPOINT, HOOK_ENDPOINT, hookSecret, repositoryByGitDir, repositoryPaths } from '../app/Actions/Git/hooks'
import { malwareReportLines, refsToExclude, reportLines, safeQuarantine, scanMalwareUpdate, scanUpdate } from '../app/Actions/Git/scan'
import { normalizeMalwarePolicy } from '../app/Actions/Security/malware'
import { CONFIGURED_SCAN_BUDGET_MS, ConfiguredPatternError, instancePatterns, pushProtectionSettings } from '../app/Actions/Git/patterns'
import { decideBypass, readBypass } from '../app/Actions/Git/bypass'
import { auditEvent } from '../app/Audit/events'
import { auditFrom } from '../app/Actions/Git/audit'
import type { QuarantineEnv } from '../app/Actions/Git/scan'
import { decidePush, requiresPullRequest, rulesFor } from '../app/Actions/Git/protection'
import { isTrue } from '../app/Actions/Support/sql'
import { parseRefLines, parseRefUpdates, ZERO_SHA } from '../app/Actions/Git/push'
import { GIT_MOUNT, gitService, parseGitUrl } from '../app/Actions/Git/storage'
import { handleRequest as handleLfsRequest } from 'ts-git-lfs'
import { actorFrom, blobObjectStore, DatabaseLockStore, endpointFor } from '../app/Actions/Git/lfs'

/**
 * The git wire protocol, at the root.
 *
 * `git clone https://host/owner/repo.git` asks for
 * `/owner/repo.git/info/refs`, so these cannot sit under `/api`. They are
 * registered here and mounted with an empty prefix by `app/Routes.ts`.
 *
 * Everything streams. A packfile for a real repository is far larger than
 * anything worth holding in memory, and buffering it would pass every test
 * written against a small repository and fall over on the first big one.
 */

/** The `# service=...` banner that opens a smart-HTTP advertisement. */
function packetLine(payload: string): string {
  const length = (payload.length + 4).toString(16).padStart(4, '0')
  return `${length}${payload}`
}

async function authorize(request: any, service: 'upload-pack' | 'receive-pack') {
  const parsed = parseGitUrl(new URL(request.url).pathname)
  if (!parsed)
    return { ok: false as const, status: 404 }

  /*
   * An anonymous request is challenged, whether or not the repository exists.
   *
   * git sends a credential only after a 401 asks for one - one in the URL, a
   * credential helper, `GIT_ASKPASS`, all of them. This answered an anonymous
   * request for a private repository with 404, to keep its existence quiet,
   * and so no private repository could be cloned over HTTP by anybody: git
   * read the 404, gave up, and never offered the token it was holding. A
   * challenge for *every* anonymous request keeps the secret just as well - a
   * repository that is not there is challenged too, as GitHub does - and lets
   * git answer it. Somebody who did authenticate and may not read the
   * repository still gets 404 below.
   */
  const authorization = request.headers?.get?.('authorization') ?? null
  const repository = await findRepositoryByPath(parsed.owner, parsed.name)
  if (!repository)
    return { ok: false as const, status: authorization ? 404 : 401 }

  const token = await tokenFromBasicAuth(authorization)
  const userId = token?.userId ?? null
  let allowed = await mayUseService(repository, userId, service, token)

  /*
   * A running job reading its own repository, with the credential it was
   * claimed with: how a runner off the instance's host checks out a private
   * repository (`jobMayRead`). Reads only - a job's credential never pushes.
   */
  if (!allowed && !token && service === 'upload-pack') {
    const { jobMayRead } = await import('../app/Actions/Runner/authenticate')
    allowed = await jobMayRead(basicAuthSecret(authorization), Number(repository.id))
  }

  if (allowed && token) {
    // Not awaited: an unused token being visible as unused is worth a write,
    // but not worth delaying a clone for, and never worth failing one over.
    void recordTokenUse(token.tokenId, request.headers?.get?.('x-forwarded-for') ?? null)
  }

  if (!allowed) {
    // Anonymous: a challenge, for any repository (see above). Authenticated
    // and refused: 404 for a private repository - the credential is real, and
    // telling it the repository exists is the one thing it may not learn -
    // and 403 for a public one it may read but not push to.
    if (!authorization)
      return { ok: false as const, status: 401 }
    return { ok: false as const, status: repository.visibility === 'public' ? 403 : 404 }
  }

  // `servablePathFor`, not `diskPathFor`: a repository this node has not
  // materialized yet is a cache miss rather than a 404, and this is the line
  // that makes that true for every clone, fetch and push over HTTP.
  const path = await servablePathFor(parsed.owner, parsed.name)
  if (!path)
    return { ok: false as const, status: 404 }

  return { ok: true as const, path, repositoryId: Number(repository.id), userId }
}

/**
 * Compare two secrets without leaking how far they matched.
 *
 * The window is small here - this is loopback, and the secret is long - but a
 * comparison that returns early is a comparison that can be measured, and
 * doing it right costs one loop.
 */
function sameSecret(offered: string, expected: string): boolean {
  const a = new TextEncoder().encode(offered)
  const b = new TextEncoder().encode(expected)

  let difference = a.length ^ b.length
  for (let i = 0; i < b.length; i += 1)
    difference |= (a[i] ?? 0) ^ b[i]!

  return difference === 0
}

function unauthorized(status: number): Response {
  const headers: Record<string, string> = {}
  if (status === 401)
    headers['WWW-Authenticate'] = 'Basic realm="ReviewOS"'

  return new Response(status === 401 ? 'Authentication required' : 'Not found', { status, headers })
}

/**
 * Ref advertisement: the first thing a clone or push asks for.
 */
/*
 * The git wire protocol, throttled generously.
 *
 * 300 a minute per credential. A clone is one request and a fetch is two, so a
 * person cannot reach this and a CI fleet on one token has to be trying. What it
 * stops is the case worth stopping: a loop that re-clones in a retry, which
 * costs a `git upload-pack` per attempt and is the most expensive thing an
 * unauthenticated-looking request can ask this server to do.
 *
 * The internal gate and hook endpoints below are deliberately *not* throttled.
 * They are called by scripts this server wrote into the repository, once per
 * push, and a limit there would refuse a legitimate push under load - which
 * fails the push rather than protecting anything.
 */
/**
 * Every wire route, at the root and under `/git`.
 *
 * The root is what the API process has always served and what the tests drive.
 * It is not what a client can reach: on a deployed instance the page process
 * owns `/` and proxies to the API by prefix, so `GET /{owner}/{repo}.git/info/refs`
 * was answered with a rendered HTML page and `git clone` reported that the
 * repository did not exist. Every repository. Since the day it was deployed.
 *
 * So the same handlers answer under `GIT_MOUNT` too, which `config/server.ts`
 * proxies wholesale, and `parseGitUrl` takes the mount off so a handler cannot
 * tell which door it came through. The POSTs are already proxied by method -
 * the default rule sends every mutating verb to the API - but they are
 * registered here as well, because a client that clones from the mount posts
 * its pack to the mount.
 */
function wire(method: 'get' | 'post' | 'put', pattern: string, handler: any) {
  const registered = ['', GIT_MOUNT].map(prefix => (route as any)[method](`${prefix}${pattern}`, handler))

  /*
   * Both copies get whatever is chained on, which is the point: a `skipCsrf`
   * or a throttle applied to one door and not the other is a route that
   * behaves differently depending on how the client reached it - and the door
   * that would have been missed is the only one clients use.
   */
  const both = {
    skipCsrf() {
      for (const entry of registered)
        entry?.skipCsrf?.()

      return both
    },
    middleware(...args: any[]) {
      for (const entry of registered)
        entry?.middleware?.(...args)

      return both
    },
  }

  return both
}

wire('get', '/{owner}/{repository}/info/refs', async (request: any) => {
  const url = new URL(request.url)
  const service = gitService(url.pathname, url.searchParams)

  // Without a service parameter this is a request for the dumb protocol, which
  // is not served: it needs the repository to keep an `info/refs` file up to
  // date, and every git since 1.6.6 speaks the smart one.
  if (!service)
    return new Response('Smart HTTP protocol required', { status: 400 })

  const auth = await authorize(request, service)
  if (!auth.ok)
    return unauthorized(auth.status)

  // The repository is named as the service's own argument, not as `.`. See the
  // note on `streamService`: these commands resolve their positional argument
  // themselves and ignore `--git-dir`, so `.` advertised the refs of whatever
  // directory the server process happened to be running in.
  const child = await spawnGitLimited('heavy', auth.path, serviceArgs(auth.path, service, { advertiseRefs: true }))

  if (!child)
    return saturated()

  // The advertisement preamble, then git's own output pulled one chunk at a
  // time (`stdoutStream`): a slow client slows git rather than filling this
  // process with the difference.
  const preamble = new TextEncoder().encode(`${packetLine(`# service=git-${service}\n`)}0000`)
  const advertisement = stdoutStream(child).getReader()

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(preamble)
    },
    async pull(controller) {
      const { done, value } = await advertisement.read()

      if (done)
        controller.close()
      else
        controller.enqueue(value)
    },
    cancel(reason) {
      void advertisement.cancel(reason)
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': `application/x-git-${service}-advertisement`,
      // git caches aggressively otherwise, and a stale ref advertisement makes
      // a fetch quietly miss commits.
      'Cache-Control': 'no-cache, max-age=0, must-revalidate',
      'Pragma': 'no-cache',
    },
  })
}).skipCsrf().middleware('throttle:300,1m')

/**
 * The checkpoint bundle, over plain HTTP.
 *
 * What `bundle.checkpoint.uri` on the repository points at. A client that
 * speaks `bundle-uri` fetches this first and then asks `upload-pack` only for
 * what has landed since - which moves the expensive half of a clone off the
 * server and onto static storage, and is phase 15's clone storm answered
 * without a replica.
 *
 * **Authorized exactly like a fetch**, through the same `authorize` the wire
 * protocol uses. A checkpoint is the whole repository in one file, so serving
 * it more freely than `upload-pack` would make every private repository
 * readable by anybody who guessed the URL.
 *
 * A repository with no checkpoint answers 404, which is what a client that
 * asked speculatively should get - and it falls back to an ordinary clone.
 */
wire('get', '/{owner}/{repository}/bundles/checkpoint', async (request: any) => {
  const auth = await authorize(request, 'upload-pack')

  if (!auth.ok)
    return unauthorized(auth.status)

  const parsed = parseGitUrl(new URL(request.url).pathname)
  const repository = parsed ? await findRepositoryByPath(parsed.owner, parsed.name) : null

  if (!repository)
    return new Response('Not found', { status: 404 })

  const { latestCheckpoint } = await import('../app/Actions/Git/checkpoint')
  const { blobStore } = await import('../app/Actions/Git/blobs')

  const store = await blobStore()
  const checkpoint = await latestCheckpoint(Number(repository.id), store)

  if (!checkpoint)
    return new Response('No checkpoint', { status: 404 })

  const stream = await store.get(checkpoint.key)

  if (!stream)
    return new Response('No checkpoint', { status: 404 })

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-git-bundle',
      'Content-Length': String(checkpoint.bytes),
      // A checkpoint is immutable at its sequence, but the URI is stable
      // across checkpoints - so it is revalidated rather than held.
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}).skipCsrf().middleware('throttle:300,1m')

/** Fetch and clone. */
wire('post', '/{owner}/{repository}/git-upload-pack', async (request: any) => {
  const auth = await authorize(request, 'upload-pack')
  if (!auth.ok)
    return unauthorized(auth.status)

  return streamService(request, auth.path, 'upload-pack', auth.repositoryId)
}).skipCsrf().middleware('throttle:300,1m')

/** Push. */
wire('post', '/{owner}/{repository}/git-receive-pack', async (request: any) => {
  const auth = await authorize(request, 'receive-pack')
  if (!auth.ok)
    return unauthorized(auth.status)

  /*
   * Who is pushing, handed to git so the pre-receive hook can hand it back.
   *
   * The hook is a separate process posting to a loopback endpoint, and it does
   * not forward this request's `Authorization` header - so without this the
   * gate has no idea who is pushing over HTTP. The SSH daemon has always set
   * the same variable (`app/Actions/Git/ssh.ts`); this is the other half, and
   * until it existed a push over HTTPS was an anonymous one as far as branch
   * restrictions and the bypass log were concerned.
   */
  return streamService(request, auth.path, 'receive-pack', undefined, {
    REVIEWOS_ACTOR_ID: auth.userId === null ? '' : String(auth.userId),
  })
}).skipCsrf().middleware('throttle:300,1m')

/**
 * How long the gate's checks may take, in total.
 *
 * Well inside `GATE_HOOK_TIMEOUT_MS`, the hook's own wait, so a slow scan
 * reaches the pusher as a refusal that names itself rather than as a hook that
 * gave up - which, since the hook now refuses on a timeout too, would be a
 * refusal with no reason in it.
 */
const GATE_CHECK_BUDGET_MS = 40_000

/** What is left of the gate's budget, capped, and never below one. */
function remainingBudget(deadline: number, cap = 20_000): number {
  return Math.max(1, Math.min(cap, Math.ceil(deadline - performance.now())))
}

/**
 * Whether moving a branch from `before` to `after` drops history.
 *
 * `false` for a fast-forward, `true` when `before` is no longer reachable, and
 * `null` when git could not say - an object it cannot read, a timeout - which
 * the branch rules refuse with that reason rather than calling it a force push
 * it may not be. `merge-base --is-ancestor` answers 0 or 1; anything else is
 * git failing, and was read as "forced" before.
 *
 * In the quarantine, because `after` is one of the pushed commits.
 */
async function dropsHistory(path: string, before: string, after: string, quarantine: QuarantineEnv, deadline: number): Promise<boolean | null> {
  const result = await runGit(path, ['merge-base', '--is-ancestor', before, after], {
    env: quarantine as Record<string, string>,
    timeoutMs: remainingBudget(deadline),
    deadline,
  })

  if (result.code === 0)
    return false
  if (result.code === 1)
    return true

  return null
}

/**
 * Whether the commits a push adds include a merge, or null when git could not
 * say.
 *
 * The range is what the push introduces: `before..after` for an update, and
 * for a created branch everything not already reachable from another ref,
 * which is what `--not --all` means while the new ref is not yet written.
 */
async function carriesMergeCommit(
  path: string,
  update: { before: string, after: string, change: string },
  quarantine: QuarantineEnv,
  deadline: number,
): Promise<boolean | null> {
  const range = update.change === 'created' || update.before === ZERO_SHA
    ? [update.after, '--not', '--all']
    : [update.after, `^${update.before}`]

  const result = await runGit(path, ['rev-list', '--min-parents=2', '--max-count=1', ...range], {
    env: quarantine as Record<string, string>,
    timeoutMs: remainingBudget(deadline),
    deadline,
  })

  if (!result.ok)
    return null

  return result.stdout.trim() !== ''
}

/**
 * Where the pre-receive hook asks whether a push may land.
 *
 * The only endpoint in the product that can refuse work that has not happened
 * yet, which is the whole point: once `receive-pack` has written the ref, the
 * dropped commits are unreachable and everybody who fetches has the rewritten
 * history. Refusing afterwards is a notification.
 *
 * Whether a push is a *force* push is asked of git rather than of the client.
 * `--force` is a flag the client chooses to send; dropping history is what
 * actually happened, and the honest test is whether the commit the branch used
 * to point at is still reachable from the one it now points at.
 */
// Git's own wire protocol, streamed: kept whole next to its route.
// pickier-disable-next-line pickier/no-inline-route-handlers
route.post(GATE_ENDPOINT, async (request: any) => {
  const secret = hookSecret()
  if (!secret)
    return new Response('Not found', { status: 404 })

  const offered = String(request.headers?.get?.('x-git-hook-secret') ?? '')
  if (!sameSecret(offered, secret))
    return new Response('Not found', { status: 404 })

  /*
   * What the WAL needs, filled in once the repository is known.
   *
   * The log is written *here*, in the gate, rather than at post-receive: the
   * whole point is that a push is written down before it is acknowledged, and
   * post-receive runs after git has already accepted it. Recorded on the way
   * out through `allow()`, so every path that lets a push through records it
   * and no path can be added later that forgets to.
   *
   * This and the record below it carry everything their write needs rather than
   * reaching for `repository`, which is declared *after* `allow` - and `allow()`
   * is called twice before that line runs. Naming it in there would be a
   * temporal dead zone waiting for whoever adds the next field.
   */
  let walTarget: { repositoryId: number, path: string, updates: ReturnType<typeof parseRefUpdates> } | null = null

  /*
   * An administrator's exemption that actually changed the answer, if one did.
   *
   * Filled in below and written on the way out through `allow()`, for the same
   * reason the log is: a push refused further down - by push protection, say -
   * never landed, and recording "protection was bypassed" for a push that never
   * happened would put a false alarm in the one place somebody looks when they
   * are already worried.
   */
  let adminBypass:
    | { refs: string[], reasons: string[], actorId: number | null, repositoryId: number, organizationId: number | null }
    | null = null

  const allow = async (extra: Record<string, unknown> = {}): Promise<Response> => {
    const recorded = await recordWal(walTarget, payload)

    // `required` and the log could not be written: the push is refused. This
    // is the deliberate inversion of the fail-open rule that governs branch
    // protection - see config/git-wal.ts for why the two want opposite
    // failure modes.
    if (recorded === 'failed') {
      return new Response(
        JSON.stringify({
          ok: false,
          refused: [{
            ref: '',
            reason: 'This instance requires every push to be written to its log before it is accepted, and the log could not be written. Nothing was lost; try again.',
          }],
        }),
        { headers: { 'Content-Type': 'application/json' } },
      )
    }

    /*
     * The only trace such a push leaves.
     *
     * Everything else about it looks like an ordinary push, which is precisely
     * the problem: without this line, "the branch was protected and the history
     * was rewritten anyway" has no record anybody can find, and the exemption
     * becomes indistinguishable from a protection that was never really on.
     */
    if (adminBypass) {
      await auditEvent('branch:protection-admin-bypass', {
        subject: { type: 'repository', id: adminBypass.repositoryId },
        actorId: adminBypass.actorId,
        ...await auditFrom(request),
        repositoryId: adminBypass.repositoryId,
        organizationId: adminBypass.organizationId,
        detail: {
          refs: adminBypass.refs,
          // The refs alone do not say whether a branch was force pushed,
          // deleted, or written by somebody its restriction excludes, and those
          // are three different mornings.
          would_have_refused: adminBypass.reasons,
        },
      })
    }

    return new Response(
      JSON.stringify({ ok: true, ...extra }),
      { headers: { 'Content-Type': 'application/json' } },
    )
  }

  const payload = await request.json().catch(() => null)
  const gitDir = String(payload?.gitDir ?? '')
  const { updates, unreadable } = parseRefLines(String(payload?.updates ?? ''))

  /*
   * Everything this gate checks, it checks inside this budget - well inside
   * the hook's own timeout (`GATE_HOOK_TIMEOUT_MS`), so a slow scan comes back
   * as a refusal that says why rather than as a hook that gave up. The WAL
   * write in `allow()` is outside it: required WAL has its own, longer wait.
   */
  const deadline = performance.now() + GATE_CHECK_BUDGET_MS

  const refuse = (refused: Array<{ ref: string, reason: string }>): Response =>
    new Response(JSON.stringify({ ok: false, refused }), { headers: { 'Content-Type': 'application/json' } })

  /*
   * A line this gate cannot read is a ref it cannot judge, so the push is
   * refused. These used to be dropped, and a push whose every line was dropped
   * - `refs/heads/fix+aws` was enough - was judged as touching nothing and
   * allowed past branch rules, both scans and the log.
   */
  if (unreadable.length > 0) {
    return refuse(unreadable.slice(0, 10).map(line => ({
      ref: '',
      reason: `The forge could not read the ref update "${line.slice(0, 200)}", so it cannot check it. Nothing was changed.`,
    })))
  }

  if (updates.length === 0)
    return allow()

  if (!gitDir)
    return refuse([{ ref: '', reason: 'The hook did not say which repository this push is for. Nothing was changed.' }])

  /*
   * A repository the forge cannot bind to a row is one it has no rules,
   * policy or log for. Allowing it would be judging the push against nothing;
   * the hooks are only installed in repositories the forge created.
   */
  const repository: any = await repositoryByGitDir(gitDir)
  if (!repository)
    return refuse([{ ref: '', reason: 'The forge does not recognise this repository, so it cannot check this push. Nothing was changed.' }])

  const path = repositoryPaths(gitDir).absolute
  const refused: Array<{ ref: string, reason: string }> = []

  // Everything the log needs is known now. A push refused below never reaches
  // `allow()` and so never becomes a row, which is what keeps `pending` to its
  // one meaning: allowed, and not yet confirmed to have landed.
  walTarget = { repositoryId: Number(repository.id), path, updates }

  // Branch rules first. They are a database read and an occasional
  // `merge-base`, where the scan below reads the patch of every commit - and a
  // push that is going to be refused for touching a protected branch should be
  // refused before anything expensive happens.
  const rules: any[] = await db
    .selectFrom('protected_branches')
    .select(['pattern', 'allow_force_push', 'allow_deletion', 'enforce_admins', 'push_restrictions', 'required_approvals', 'required_checks', 'require_linear_history'])
    .where('repository_id', '=', Number(repository.id))
    .execute()

  /*
   * Whether this repository is a mirror, which refuses pushes on its own.
   *
   * Read unconditionally, and `decidePush` is called unconditionally below.
   * Both were previously behind `rules.length > 0`, and a mirror with no branch
   * rules - which is every mirror, since nobody writes protection rules for a
   * copy - would have skipped the check entirely and accepted a push that the
   * next sync silently discards.
   */
  const mirror: any = await db
    .selectFrom('repository_mirrors')
    .select(['enabled', 'allow_local_pushes'])
    .where('repository_id', '=', Number(repository.id))
    .executeTakeFirst()

  /*
   * Who is pushing.
   *
   * Only asked when a rule could turn on the answer, because it is three
   * queries and the overwhelming majority of pushes are covered by no rule at
   * all. `enforce_admins` and `push_restrictions` are the two that need it -
   * the first to know whether this person could have removed the rule instead,
   * the second to match a handle and a set of team slugs.
   *
   * The id arrives on the hook's payload: SSH puts it there from the daemon's
   * environment, HTTP from `git-receive-pack` above. It is trusted for the same
   * reason the rest of the body is - the request carried the hook secret, so it
   * came from a hook this instance wrote and started.
   */
  const actorId = payload?.actorId ? Number(payload.actorId) : null
  const actor = rules.length > 0 && Number.isFinite(actorId as number)
    ? await pushActorFor(repository, actorId)
    : null

  /*
   * The pushed objects, which only exist in git's quarantine until this gate
   * answers. Every question below is about a commit the push carries, and
   * asked without these git cannot see it: `merge-base` exited 128 on the new
   * commit, that read as "not an ancestor", and every fast-forward to a branch
   * that forbids force pushes was refused as a force push.
   */
  const quarantine = safeQuarantine(payload?.quarantine, path)

  /*
   * Whether the repository had any branch before this push, asked once and
   * only when a creation lands on a branch that requires review - the one
   * case it decides (see `allowsUpdate`).
   */
  let initialPush: boolean | undefined
  const isInitialPush = async (): Promise<boolean> => {
    if (initialPush === undefined) {
      const heads = await runGit(path, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/heads/'], { timeoutMs: remainingBudget(deadline) })
      // Unknown is not empty: a repository git could not list is treated as
      // having branches, which keeps the review rule in force.
      initialPush = heads.ok && heads.stdout.trim() === ''
    }

    return initialPush
  }

  const judged = []
  for (const update of updates) {
    // Only asked when a rule could refuse it, because each costs a git process
    // per ref and most pushes are covered by no rule at all. A mirror needs no
    // such question: it refuses whether or not history was dropped.
    const matching = update.kind === 'branch' ? rulesFor(rules, update.name) : []

    const isForced = update.change === 'updated' && matching.length > 0
      ? await dropsHistory(path, update.before, update.after, quarantine, deadline)
      : false

    const introducesMerge = update.change !== 'deleted' && matching.some(rule => isTrue(rule.require_linear_history))
      ? await carriesMergeCommit(path, update, quarantine, deadline)
      : undefined

    const initial = update.change === 'created' && matching.some(requiresPullRequest)
      ? await isInitialPush()
      : undefined

    judged.push({ update, isForced, introducesMerge, initialPush: initial })
  }

  const decided = decidePush(rules, judged, { mirror: mirror ?? null }, actor)

  /*
   * What the same push would have been told without the exemption.
   *
   * Computed only for an administrator on a rule that grants one, so it costs
   * nothing on any other push - and it is the only way to tell an exemption
   * that was *used* from one that merely exists. Recording every push by an
   * admin to an unbound branch would bury the one that mattered.
   *
   * Pure, and over the same judged updates, so it asks git nothing a second
   * time.
   */
  if (actor?.isAdmin) {
    const bound = decidePush(rules, judged, { mirror: mirror ?? null }, { ...actor, isAdmin: false })
    const skipped = bound.refused.filter(one => !decided.refused.some(also => also.ref === one.ref))

    if (skipped.length > 0) {
      adminBypass = {
        refs: skipped.map(one => one.ref),
        reasons: skipped.map(one => one.reason),
        actorId,
        repositoryId: Number(repository.id),
        // Scoped so this reaches the repository's organization owner, rather
        // than only an instance administrator.
        organizationId: repository.owner_type === 'organization' ? Number(repository.owner_id) : null,
      }
    }
  }

  refused.push(...decided.refused)

  if (refused.length > 0)
    return refuse(refused)

  // Malware pass over every new blob (including binaries) in git's quarantine.
  const malware = await scanMalwarePushed(payload, path, repository, updates, deadline)
  if (malware.refused.length > 0)
    return refuse(malware.refused)

  // Push protection. Scanning after the fact is a cleanup procedure: by then
  // the credential is in the reflog, in every clone, and possibly in a mirror.
  // This is the one moment where refusing prevents anything.
  const settings = await pushProtectionSettings()
  if (!settings.enabled)
    return allow(malware.warnings.length > 0 ? { warnings: malware.warnings } : {})

  const protection = await scanPushed(payload, path, repository, updates, deadline)
  if (protection.length === 0)
    return allow(malware.warnings.length > 0 ? { warnings: malware.warnings } : {})

  // Somebody has looked at a finding and decided it is wrong. The bypass is
  // easy to use and impossible to use quietly - see `app/Actions/Git/bypass`.
  const bypass = decideBypass(readBypass(payload?.pushOptions ?? []), settings)

  if (bypass.allowed) {
    const token = await tokenFromBasicAuth(request.headers?.get?.('authorization') ?? null)

    // Over HTTPS the pusher is whoever the Authorization header names. Over SSH
    // there is no header: the identity came from a key, and the daemon put it
    // in the hook's environment. Without this an SSH bypass is recorded against
    // nobody, which is the one thing the audit trail exists to prevent.
    const actorId = token?.userId ?? (payload?.actorId ? Number(payload.actorId) : null)

    await auditEvent('push:protection-bypassed', {
      subject: { type: 'repository', id: Number(repository.id) },
      actorId: Number.isFinite(actorId as number) ? actorId : null,
      // The token, the address and the user agent in one line. A push over HTTP
      // is always a token and never a session, so the first of those is what
      // says *which* credential overrode the protection.
      ...await auditFrom(request),
      // Scope, so this shows up when the repository's organization owner asks
      // what happened rather than only when an instance administrator does.
      repositoryId: Number(repository.id),
      organizationId: repository.owner_type === 'organization' ? Number(repository.owner_id) : null,
      reason: bypass.reason,
      detail: {
        refs: protection.map(one => one.ref),
        findings: protection.map(one => one.reason),
      },
    })

    return allow({ bypassed: true })
  }

  // A refusal that does not say what to do next is the one that turns into
  // "just disable the scanner".
  const help = bypass.message
    || (settings.allowBypass
      ? 'If this is not a credential: git push -o secret-scan=bypass -o reason="why"'
      : 'Push protection cannot be bypassed on this instance.')

  return new Response(
    JSON.stringify({ ok: false, refused: [...protection, { ref: '', reason: help }] }),
    { headers: { 'Content-Type': 'application/json' } },
  )
}).skipCsrf()

/**
 * Scan what a push is carrying, and say what has to be taken out.
 *
 * Returns one entry per ref, because git reports a refusal per ref and a push
 * of three branches where one carries a key should name that branch.
 *
 * A scan that could not finish is reported the way a finding is: refused
 * under the `refuse` policy, a warning under `warn`. It has not shown the push
 * is clean, and reading its empty findings as clean was how a saturated
 * process pool or a slow scanner let anything through.
 */
async function scanMalwarePushed(
  payload: any,
  path: string,
  repository: any,
  updates: ReturnType<typeof parseRefUpdates>,
  deadline: number,
): Promise<{ refused: Array<{ ref: string, reason: string }>, warnings: string[] }> {
  const policy = normalizeMalwarePolicy(repository?.malware_scan_policy)
  const quarantine = safeQuarantine(payload?.quarantine, path)
  const creating = updates.filter(update => update.change === 'created')
  const excludeRefs = creating.length > 0
    ? await refsToExclude(path, updates.map(update => update.ref), quarantine)
    : []

  const refused: Array<{ ref: string, reason: string }> = []
  const warnings: string[] = []

  for (const update of updates) {
    if (update.change === 'deleted')
      continue

    const result = await scanMalwareUpdate(path, update.before, update.after, {
      quarantine,
      excludeRefs,
      repositoryId: Number(repository?.id) || null,
      deadline,
    })

    if (result.findings.length === 0 && !result.failed)
      continue

    const lines = result.findings.length > 0
      ? [`${update.name} carries malware:`, ...malwareReportLines(result.findings, result.truncated)].join('\n')
      : `${update.name} could not be fully scanned for malware, so the forge cannot say it is clean. Nothing was changed; try again.`

    if (policy === 'warn')
      warnings.push(lines)
    else
      refused.push({ ref: update.ref, reason: lines })
  }

  return { refused, warnings }
}

async function scanPushed(
  payload: any,
  path: string,
  repository: any,
  updates: ReturnType<typeof parseRefUpdates>,
  gateDeadline: number,
): Promise<Array<{ ref: string, reason: string }>> {
  if (repository.push_protection === false)
    return []

  try {
    // The quarantine, forwarded by the hook. Without it none of the pushed
    // objects are readable from this process and the scan silently finds
    // nothing - see `app/Actions/Git/scan.ts`.
    const quarantine = safeQuarantine(payload?.quarantine, path)
    const deadline = performance.now() + CONFIGURED_SCAN_BUDGET_MS
    const extra = await instancePatterns(deadline)
    const creating = updates.filter(update => update.change === 'created')
    const excludeRefs = creating.length > 0
      ? await refsToExclude(path, updates.map(update => update.ref), quarantine, extra.length ? deadline : undefined)
      : []

    const refused: Array<{ ref: string, reason: string }> = []

    for (const update of updates) {
      // A deletion introduces no content, and the one push that must always be
      // allowed is the one that takes a secret out.
      if (update.change === 'deleted')
        continue

      const result = await scanUpdate(path, update.before, update.after, {
        quarantine,
        excludeRefs,
        extra,
        // Instance patterns run against their own tight budget; the built-in
        // detectors get what is left of the gate's.
        deadline: extra.length ? deadline : gateDeadline,
      })

      // A scan that did not run is not a clean one. This returned no
      // findings whenever git failed or no process slot was free, which is
      // exactly what a push storm produces.
      if (result.failed) {
        refused.push({
          ref: update.ref,
          reason: `${update.name} could not be scanned for credentials, so the forge cannot say it is clean. Nothing was changed; try again.`,
        })
        continue
      }

      if (result.findings.length === 0)
        continue

      refused.push({
        ref: update.ref,
        reason: [
          `${update.name} carries what looks like a credential:`,
          ...reportLines(result.findings, result.truncated),
        ].join('\n'),
      })
    }

    return refused
  }
  catch (error) {
    // Configured or not, a scan that threw did not finish, and the refs it
    // was checking are refused with the reason rather than waved through.
    const reason = error instanceof ConfiguredPatternError
      ? error.message
      : 'The credential scan could not finish, so the forge cannot say this push is clean. Nothing was changed; try again.'

    return updates.filter(update => update.change !== 'deleted')
      .map(update => ({ ref: update.ref, reason }))
  }
}

/**
 * Where the post-receive hook reports a push.
 *
 * Local to the instance: the hook runs on the same machine as the application
 * and posts to loopback, so this is not an endpoint anybody outside is meant
 * to reach. The shared secret is what makes it answerable at all, and with no
 * secret configured the endpoint does not exist rather than accepting
 * everything - a default secret is a published secret.
 *
 * The secret gets a request *heard*, and nothing further is taken on trust.
 * Every ref line is re-parsed and shape-checked, the repository is resolved
 * from its path on disk rather than from a name in the body, and all the actual
 * work happens in a job that reads what the repository now contains. A caller
 * who guesses the secret can ask the application to look at a repository; they
 * cannot tell it what it will find.
 *
 * It answers immediately. A hook that waits is a `git push` that waits, and
 * walking the commits of a large push takes longer than anybody should stand at
 * a prompt for.
 */
// Git's own wire protocol, streamed: kept whole next to its route.
// pickier-disable-next-line pickier/no-inline-route-handlers
route.post(HOOK_ENDPOINT, async (request: any) => {
  const secret = hookSecret()
  if (!secret)
    return new Response('Not found', { status: 404 })

  const offered = String(request.headers?.get?.('x-git-hook-secret') ?? '')

  // 404 rather than 401, the same answer a private repository gives: a 401
  // confirms the endpoint is here and worth guessing at.
  if (!sameSecret(offered, secret))
    return new Response('Not found', { status: 404 })

  const payload = await request.json().catch(() => null)
  const gitDir = String(payload?.gitDir ?? '')
  const updates = parseRefUpdates(String(payload?.updates ?? ''))

  if (!gitDir || updates.length === 0)
    return new Response(JSON.stringify({ ok: true, updates: 0 }), {
      headers: { 'Content-Type': 'application/json' },
    })

  const { default: ProcessPushJob } = await import('../app/Jobs/ProcessPushJob')
  await ProcessPushJob.dispatch({ gitDir, updates })

  /*
   * The push landed, so its log entry is no longer pending.
   *
   * Never fails the report: post-receive runs after git has accepted the
   * commits, and an entry left pending is exactly what the reconciler sweeps -
   * it compares pending rows against the repository's real refs and commits
   * or voids them. So the cost of missing this is a row that gets settled
   * later, which is the right cost for something on the acknowledged path.
   */
  try {
    const { commitLanded } = await import('../app/Actions/Git/wal')
    await commitLanded(gitDir, updates)
  }
  catch (error) {
    console.error('[wal] could not commit a landed push:', error)
  }

  // Noticed synchronously, because this response is the one moment the
  // pusher is guaranteed to be looking: the hook prints these lines and git
  // relays them to the terminal. Cheap - a few ancestor checks - and never
  // the reason a push report fails.
  let messages: string[] = []
  try {
    const repository: any = await repositoryByGitDir(gitDir)
    if (repository) {
      const openRows: any[] = await db
        .selectFrom('pull_requests')
        .select(['head_branch', 'head_sha'])
        .where('repository_id', '=', Number(repository.id))
        .where('state', '=', 'open')
        .execute()

      const ownerTable = repository.owner_type === 'organization' ? 'organizations' : 'users'
      const ownerRow: any = await db
        .selectFrom(ownerTable)
        .select(['handle'])
        .where('id', '=', Number(repository.owner_id))
        .executeTakeFirst()

      if (ownerRow?.handle) {
        const { stackOffersForPush } = await import('../app/Actions/Pull/stackDetect')
        messages = await stackOffersForPush({
          gitDir,
          ownerHandle: String(ownerRow.handle),
          repositoryName: String(repository.name),
          defaultBranch: String(repository.default_branch ?? 'main'),
          updates,
          openHeads: new Map(openRows.map(row => [String(row.head_branch), String(row.head_sha)])),
        })
      }
    }
  }
  catch {
    // An offer is a nicety; the push report is the job.
  }

  return new Response(JSON.stringify({ ok: true, updates: updates.length, messages }), {
    headers: { 'Content-Type': 'application/json' },
  })
}).skipCsrf()

/**
 * Write a push to the log, if this instance keeps one.
 *
 * Answers what the caller has to know: `skipped` when the log is off or there
 * is nothing to record, `recorded` when the row is written, and `failed` only
 * in `required` mode - because in `advisory` a failure is logged and the push
 * goes through, which is the entire difference between the two modes.
 */
async function recordWal(
  target: { repositoryId: number, path: string, updates: ReturnType<typeof parseRefUpdates> } | null,
  payload: any,
): Promise<'skipped' | 'recorded' | 'failed'> {
  const { walMode } = await import('../config/git-wal')
  const mode = walMode()

  if (mode === 'off') return 'skipped'
  if (!target) return mode === 'required' && parseRefUpdates(String(payload?.updates ?? '')).length > 0 ? 'failed' : 'skipped'
  if (target.updates.length === 0) return 'skipped'

  try {
    const { recordPush, walUpdatesFrom } = await import('../app/Actions/Git/wal')
    const { safeQuarantine, refsToExclude } = await import('../app/Actions/Git/scan')

    const quarantine = safeQuarantine(payload?.quarantine, target.path)
    const updates = walUpdatesFrom(target.updates)

    // What the repository already reaches, so the bundle carries the push
    // rather than the history. The same exclusion the secret scan computes,
    // and for the same reason: without it the first push of a fork bundles
    // the entire upstream project.
    const excludeRefs = await refsToExclude(target.path, updates.map(update => update.ref), quarantine)

    const entry = await recordPush({
      repositoryId: target.repositoryId,
      repositoryPath: target.path,
      updates,
      quarantine,
      excludeRefs,
    })

    if (entry) {
      /*
       * The ledger follows the log, in that order and inside the same gate.
       *
       * The sequence has been won, so this is not a race for the right to
       * write - it is the compare half of compare-and-swap, checking that the
       * refs still hold what this push was accepted against. A conflict here
       * means somebody else moved the ref between the gate and now, and git
       * will refuse the push for the same reason a moment later.
       *
       * Never fatal to the push on its own: the WAL row is the truth, and a
       * ledger that fell behind is what the drift audit exists to find. A
       * ledger that *blocked* a push would make an index more authoritative
       * than the thing it indexes.
       */
      try {
        const { applyToLedger } = await import('../app/Actions/Git/refs')
        await applyToLedger(target.repositoryId, updates, entry.sequence)
      }
      catch (error) {
        console.error('[wal] the ledger could not be updated:', error)
      }

      return 'recorded'
    }

    console.error('[wal] the push produced no log entry')
  }
  catch (error) {
    console.error('[wal] could not record a push:', error)
  }

  // Reached only when the log could not be written. `advisory` says so and
  // lets the push through - it buys backup without adding a way for a push to
  // fail; `required` refuses, which is the guarantee an operator opted into.
  return mode === 'required' ? 'failed' : 'skipped'
}

/**
 * Pipe the request body into git and its output back out, without either side
 * being held in memory.
 *
 * The repository is named as `upload-pack`'s and `receive-pack`'s own argument,
 * and that is not a detail. Both take the repository as a positional argument
 * and resolve it themselves; they do **not** read `--git-dir`. Passing `.` -
 * which this did - made every request operate on the server process's current
 * working directory, which is the application's own checkout. So a clone of any
 * URL served the forge's source code, a clone of a *private* repository served
 * it too because the permission check passed on the repository that was asked
 * for and a different one was handed over, and a push wrote its refs into the
 * application's own repository.
 *
 * It went unnoticed because everything looked right: the permission checks are
 * correct, the streaming is correct, `git clone` succeeded, and the ref
 * advertisement matched what the same wrong command produced on the command
 * line.
 */
/**
 * The transfer classes are full and stayed full for the acquire timeout.
 *
 * A 503 with `Retry-After` is the polite refusal: git clients surface the
 * message and a scripted clone loop backs off rather than piling on. The
 * alternative - queueing the request unboundedly - is how saturation becomes
 * an OOM kill that takes the served requests down with it.
 */
function saturated(): Response {
  return new Response('The server is at its concurrent transfer limit. Try again shortly.\n', {
    status: 503,
    headers: { 'Retry-After': '30' },
  })
}

/**
 * Answer a clone from the pack cache, or say no.
 *
 * Returns a response only on a hit; anything else - a request that is not a
 * plain clone, a miss, a store that errored - answers null and the caller runs
 * git exactly as it always did.
 *
 * The request body has to be read to decide, which is why this consumes it and
 * hands the bytes back through `request.cachedBody` for the caller to replay
 * into git on a miss. A clone request is a few hundred bytes of pkt-line; this
 * is not the streaming body that matters.
 */
async function servePackFromCache(request: any, repositoryId: number): Promise<Response | null> {
  // Invalid transport bytes are a request failure, not a cache miss. Reading
  // here keeps the cache's optional storage failures separate from decoding.
  const raw = await readRequestBody(request)
  if (!raw)
    return null
  try {
    const { packCacheKey, parseClone } = await import('../app/Actions/Git/packCache')
    const plan = parseClone(raw)

    if (!plan)
      return null

    const { blobStore } = await import('../app/Actions/Git/blobs')
    const store = await blobStore()
    const stream = await store.get(packCacheKey(repositoryId, plan)).catch(() => null)

    if (!stream)
      return null

    return new Response(stream, {
      headers: {
        'Content-Type': 'application/x-git-upload-pack-result',
        'Cache-Control': 'no-cache, max-age=0, must-revalidate',
        // Visible, so an operator can see the cache working rather than infer
        // it from a latency graph.
        'X-Pack-Cache': 'hit',
      },
    })
  }
  catch {
    // A cache that throws is a cache that is not used. Never a failed clone.
    return null
  }
}

/**
 * The most of a request body read to decide whether it is a cacheable clone.
 *
 * A clone request is a few hundred bytes per wanted ref; a megabyte is a
 * repository with tens of thousands of branches. Anything larger is a fetch
 * negotiation, which is never cached, and streams to git instead of being
 * held here.
 */
const PEEK_BODY_LIMIT = 1024 * 1024

/**
 * The whole request body, once, remembered for whoever needs it next - or
 * null when it is larger than `PEEK_BODY_LIMIT`, in which case the stream is
 * put back (replaying what was read) for git to take with backpressure.
 */
async function readRequestBody(request: any): Promise<Uint8Array | null> {
  if (request.__reviewosBody instanceof Uint8Array)
    return request.__reviewosBody

  const body: ReadableStream | null = request.__reviewosInputBody ?? null

  if (!body)
    return null

  const peeked = await peekGitRequestBody(body, PEEK_BODY_LIMIT)
  if ('stream' in peeked) {
    request.__reviewosInputBody = peeked.stream
    return null
  }

  request.__reviewosBody = peeked.whole

  return peeked.whole
}

/**
 * Where this clone's pack would be cached, when it is one worth caching.
 *
 * Null for every request the parser does not recognise as a plain clone,
 * which is the same rule the read side uses - so the two cannot disagree
 * about what is cacheable.
 */
async function packCacheTarget(repositoryId: number, body: Uint8Array): Promise<{ put: (stream: ReadableStream<Uint8Array>) => Promise<unknown> } | null> {
  try {
    const { packCacheKey, parseClone } = await import('../app/Actions/Git/packCache')
    const plan = parseClone(body)

    if (!plan)
      return null

    const { blobStore } = await import('../app/Actions/Git/blobs')
    const store = await blobStore()
    const key = packCacheKey(repositoryId, plan)

    return { put: (stream: ReadableStream<Uint8Array>) => store.put(key, stream) }
  }
  catch {
    return null
  }
}

async function streamService(request: any, path: string, service: 'upload-pack' | 'receive-pack', repositoryId?: number, env: Record<string, string> = {}): Promise<Response> {
  try {
    // A push's body is a packfile meant to be large, and it streams into git
    // with backpressure; every other body is bounded as it decodes.
    request.__reviewosInputBody = gitRequestBody(request.raw ?? request, service === 'receive-pack' ? { maxDecodedBytes: Number.POSITIVE_INFINITY } : {})
  }
  catch (error) {
    if (error instanceof UnsupportedGitContentEncoding)
      return new Response(error.message, { status: 415, headers: { 'Accept-Encoding': 'gzip, identity' } })
    throw error
  }
  /*
   * The pack cache, for the one shape a runner fleet produces: fifty jobs on
   * one commit sending fifty identical clone requests, each making git walk
   * the graph and compress a pack that is byte-for-byte the last one.
   *
   * Only `upload-pack`, only a request the parser fully understands as a
   * plain clone, and never a push. Everything else - a negotiated fetch, a
   * shallow or partial clone, anything unfamiliar - falls straight through to
   * git, which is the behavior this file has always had.
   */
  if (service === 'upload-pack' && repositoryId) {
    try {
      const cached = await servePackFromCache(request, repositoryId)
      if (cached)
        return cached
    }
    catch {
      return new Response('Invalid Git request body', { status: 400 })
    }
  }

  const child = await spawnGitLimited('heavy', path, serviceArgs(path, service), env)

  if (!child)
    return saturated()

  /*
   * The body, which the cache lookup above may already have consumed.
   *
   * A clone request is a few hundred bytes of pkt-line, so remembering it
   * costs nothing - and it has to be remembered, because a stream can only be
   * read once and git still needs it on a miss. A push is never read this way:
   * `receive-pack` skips the cache entirely, so its packfile still streams.
   */
  const remembered: Uint8Array | null = request.__reviewosBody ?? null
  const body: ReadableStream | null = remembered ? null : request.__reviewosInputBody

  if (remembered) {
    child.stdin.write(remembered)
    child.stdin.end()
  }
  else if (body) {
    const reader = body.getReader()
    /*
     * Whether git's stdin can still take bytes. A `drain` only ever comes
     * from a pipe that is open: when git exits mid-push (a refused pack, a
     * hook rejecting the ref, a kill) the pipe closes with the buffer still
     * full, `drain` never fires, and the await below held the pump - and the
     * request body behind it - for as long as the connection stayed up. So
     * the wait is raced against the pipe going away, and the pump stops
     * there rather than reading a body nobody will write.
     */
    let stdinGone = false
    const gone = new Promise<void>((resolveGone) => {
      const mark = () => {
        stdinGone = true
        resolveGone()
      }
      child.stdin.once('close', mark)
      child.stdin.once('error', mark)
      child.once('close', mark)
    })
    const pump = async () => {
      for (;;) {
        if (stdinGone)
          break

        const { done, value } = await reader.read()
        if (done || stdinGone)
          break

        // `write()` answering false means git is indexing slower than the
        // push is arriving. Await `drain` rather than writing on: without
        // this, a fast push of a large packfile buffers unboundedly in this
        // process while git catches up.
        if (!child.stdin.write(value))
          await Promise.race([new Promise<void>(resolveDrain => child.stdin.once('drain', resolveDrain)), gone])
      }

      if (stdinGone)
        await reader.cancel().catch(() => undefined)
      else
        child.stdin.end()
    }
    pump().catch(() => killGitTree(child))
  }
  else {
    child.stdin.end()
  }

  /*
   * A miss that is cacheable fills the cache on the way out.
   *
   * The client controls pulls. A bounded cache branch is abandoned if the
   * store cannot keep up, so a slow peer cannot grow an unbounded tee queue. A
   * failed write means the next identical clone misses too, which is the
   * correct cost of a cache that cannot be written.
   */
  if (service === 'upload-pack' && repositoryId && remembered) {
    const stored = await packCacheTarget(repositoryId, remembered)

    if (stored) {
      const toClient = cacheStdout(child, stored.put)

      return new Response(toClient, {
        headers: {
          'Content-Type': `application/x-git-${service}-result`,
          'Cache-Control': 'no-cache, max-age=0, must-revalidate',
          'X-Pack-Cache': 'miss',
        },
      })
    }
  }

  // Pull-based (`stdoutStream`), so a slow client slows git rather than
  // filling this process with a packfile the network has not taken yet.
  return new Response(stdoutStream(child), {
    headers: {
      'Content-Type': `application/x-git-${service}-result`,
      'Cache-Control': 'no-cache, max-age=0, must-revalidate',
    },
  })
}

/**
 * Git LFS.
 *
 * `git lfs` asks `/owner/repo.git/info/lfs/objects/batch`, under the same
 * prefix as the wire protocol and for the same reason - it is discovered from
 * the clone URL rather than configured.
 *
 * The protocol is `ts-git-lfs`. Everything below is the three things it will
 * not decide for a host: where the objects live, who may read and write them,
 * and where locks are kept. Permissions come from `mayUseService`, the same
 * function the wire protocol asks, because LFS is a way of reading a
 * repository's contents like any other and a second opinion about that is a
 * bug waiting for the two to disagree.
 */
/**
 * One handler for every LFS endpoint.
 *
 * `ts-git-lfs` works out which endpoint this is from the URL, so the routes
 * below only exist to tell this router which paths to send here. They are
 * listed explicitly rather than matched with a wildcard: the set is small and
 * fixed, and a wildcard under a repository path would swallow anything added
 * beside it later.
 */
async function lfs(request: any): Promise<Response> {
  const url = new URL(request.url)
  const parsed = parseGitUrl(url.pathname.replace(/\/info\/lfs(\/.*)?$/, ''))

  if (!parsed)
    return new Response('Not found', { status: 404 })

  const repository = await findRepositoryByPath(parsed.owner, parsed.name)
  if (!repository)
    return new Response('Not found', { status: 404 })

  const token = await tokenFromBasicAuth(request.headers?.get?.('authorization') ?? null)
  const userId = token?.userId ?? null

  // Read and write are asked separately, and answered by the same rule the wire
  // protocol uses: fetching an object is a read, uploading one is a write. A
  // second opinion about permissions is a bug waiting for the two to disagree.
  const mayRead = await mayUseService(repository, userId, 'upload-pack', token)
  const mayWrite = await mayUseService(repository, userId, 'receive-pack', token)

  if (!mayRead) {
    // The same reasoning as the wire protocol: a private repository answers 404
    // rather than 401, because a 401 confirms it exists.
    if (userId === null && repository.visibility === 'public') {
      return new Response('Authentication required', {
        status: 401,
        headers: { 'WWW-Authenticate': 'Basic realm="Git LFS"' },
      })
    }

    return new Response('Not found', { status: repository.visibility === 'public' ? 403 : 404 })
  }

  const user = userId === null
    ? null
    : await db.selectFrom('users').selectAll().where('id', '=', userId).executeTakeFirst()

  const response = await handleLfsRequest(request, {
    // The blob store rather than a directory, so LFS follows the same driver
    // as everything else. On a local instance the keys resolve to the paths
    // the objects already occupy.
    objects: blobObjectStore(parsed.owner, parsed.name, {
      policy: normalizeMalwarePolicy((repository as any).malware_scan_policy),
      repositoryId: Number(repository.id),
    }),
    locks: new DatabaseLockStore(Number(repository.id)),
    endpoint: endpointFor(request, parsed.owner, parsed.name),
    authorize: () => ({ actor: actorFrom(user, mayWrite), read: mayRead, write: mayWrite }),
  })

  if (!response)
    return new Response('Not found', { status: 404 })

  // A client that has not authenticated and is refused must be told to
  // authenticate, not told no. `git lfs` tries anonymously first - it cannot
  // know whether a public repository needs a credential to push to - and it
  // treats 403 as final: the push fails with "you may not write to this
  // repository" without ever sending the credential it was holding. 401 with a
  // challenge is what makes it try again.
  //
  // Found by running the real client. Every test here sent credentials, so
  // every test passed.
  if (response.status === 403 && userId === null) {
    return new Response('Authentication required', {
      status: 401,
      headers: { 'WWW-Authenticate': 'Basic realm="Git LFS"' },
    })
  }

  return response
}

/**
 * Git LFS.
 *
 * `git lfs` asks `/owner/repo.git/info/lfs/objects/batch`, under the same
 * prefix as the wire protocol and for the same reason: it is discovered from
 * the clone URL rather than configured.
 *
 * The protocol is `ts-git-lfs`. What lives here is the three things it will not
 * decide for a host - where the objects live, who may read and write them, and
 * where locks are kept.
 */
wire('post', '/{owner}/{repository}/info/lfs/objects/batch', lfs).skipCsrf()
wire('get', '/{owner}/{repository}/info/lfs/objects/{oid}', lfs).skipCsrf()
wire('put', '/{owner}/{repository}/info/lfs/objects/{oid}', lfs).skipCsrf()
wire('post', '/{owner}/{repository}/info/lfs/verify', lfs).skipCsrf()
wire('post', '/{owner}/{repository}/info/lfs/locks', lfs).skipCsrf()
wire('get', '/{owner}/{repository}/info/lfs/locks', lfs).skipCsrf()
wire('post', '/{owner}/{repository}/info/lfs/locks/verify', lfs).skipCsrf()
wire('post', '/{owner}/{repository}/info/lfs/locks/{id}/unlock', lfs).skipCsrf()
