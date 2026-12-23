import { db } from '@stacksjs/database'
import { dispatch } from '@stacksjs/events'
import { Job } from '@stacksjs/queue'
import { GitHubClient } from '../Actions/Mirror/github-client'
import { resolveBaseShas } from '../Actions/Mirror/bases'
import type { MappedIssue, MappedPull } from '../Actions/Mirror/github'
import { buildThreads, mapIssue, mapLabel, mapPull, mapRepository, mapReviewComment, onlyIssues } from '../Actions/Mirror/github'
import {
  issueRow,
  metadataBackoffSeconds,
  metadataSince,
  pullNumberOf,
  pullRow,
  planByExternalId,
  reviewCommentRow,
  threadRow,
} from '../Actions/Mirror/metadata'
import { advanceIssueCounter, recountOpenIssues } from '../Actions/Repo/counters'

/**
 * Import a mirrored repository's issues, pull requests and review threads.
 *
 * Separate from `MirrorSyncJob` because the two cost differently and fail
 * differently. Commits come from one `git fetch`; metadata is many API calls
 * against a rate limit shared by every mirror using the same token. Folding
 * them together would mean a rate limit on the backlog stopped the commits from
 * updating, and would make the repository page say the mirror is broken when
 * only half of it is.
 *
 * The import is one-way. A mirror is a view of somewhere else, and writing
 * local review state back upstream is a different feature with a different set
 * of ways to go wrong.
 */
export default new Job({
  name: 'MirrorMetadataSyncJob',
  description: 'Import issues, pull requests and review threads from the upstream host',
  queue: 'mirrors',
  tries: 2,
  backoff: 120,

  /**
   * Runs the sync, and records a throw on the mirror before passing it on.
   *
   * The sweep decides what is due from the mirror's row. A throw used to leave
   * that row untouched, so a mirror that could not sync was due again on every
   * sweep: two of them failed about 10,900 times in six weeks, re-reading the
   * same pages from GitHub each time and spending the rate limit every other
   * mirror shares.
   *
   * Rethrown, because the queue's retry is the queue's business, and because a
   * job that returned here would leave a crash out of `failed_jobs`.
   */
  async handle(payload: { mirrorId: number }) {
    try {
      return await run(payload)
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)

      try {
        await recordFailure(Number(payload?.mirrorId), message)
      }
      catch (recordError) {
        // The usual reason is a database that is down, which is also what the
        // sync itself threw. Its error is the one worth reporting.
        console.error('[mirror] could not record a failed metadata sync:', recordError)
      }

      throw error
    }
  },
})

/** The sync itself. */
async function run(payload: { mirrorId: number }) {
  const mirrorId = Number(payload?.mirrorId)
  if (!Number.isFinite(mirrorId))
    return { ok: false, reason: 'no mirror id' }

  const mirror = await db
    .selectFrom('repository_mirrors')
    .selectAll()
    .where('id', '=', mirrorId)
    .executeTakeFirst()

  if (!mirror)
    return { ok: false, reason: 'mirror not found' }

  if (!mirror.enabled || !mirror.sync_metadata)
    return { ok: false, reason: 'metadata sync not enabled' }

  if (String(mirror.provider ?? '') !== 'github')
    return { ok: false, reason: `no metadata importer for ${mirror.provider}` }

  const owner = String(mirror.remote_owner ?? '')
  const name = String(mirror.remote_name ?? '')
  if (!owner || !name)
    return { ok: false, reason: 'mirror does not name a remote repository' }

  const repositoryId = Number(mirror.repository_id)

  // The path on disk, for the one question the API cannot answer: which of
  // the commits it names this repository actually holds.
  const repositoryRow = await db
    .selectFrom('repositories')
    .selectAll()
    .where('id', '=', repositoryId)
    .executeTakeFirst()

  // Release paths expire at deploy time. Resolve shared Git storage in the
  // same way as MirrorSyncJob, rather than trusting the cached disk_path.
  const { repositoryPath } = await import('../Actions/Git/storage')
  const { ownerHandleFor } = await import('../Actions/Repo/owner')
  const handle = repositoryRow ? await ownerHandleFor(repositoryRow) : null
  const resolved = handle && repositoryRow ? repositoryPath(handle, String(repositoryRow.name)) : { ok: false as const }

  const client = new GitHubClient({ token: await resolveToken(mirror.credential_ref) })

  // Who upstream maps to a local user. Read once: the alternative is a query
  // per row, and an import of two thousand issues would spend longer in the
  // database than on the network.
  const linked = await linkedAccounts()

  const startedAt = new Date().toISOString()
  const since = metadataSince(mirror.metadata_checkpoint_at)
  const issuesResult = await client.issues(owner, name, since)
  const pullsResult = since
    ? await client.pullDetails(owner, name, issuesResult.items.filter(item => item.pull_request).map(item => Number(item.number)))
    : await client.pulls(owner, name)
  const commentsResult = await client.reviewComments(owner, name)

  // A partial import is still worth writing. Whatever came back is real, and
  // discarding it because a later page failed means starting from nothing
  // next time and hitting the same limit at the same place.
  let failure: { error: string | null } | undefined = [issuesResult, pullsResult, commentsResult].find(r => !r.ok)

  const issues = onlyIssues(issuesResult.items)
    .map(item => mapIssue(item, linked))
    .filter((item): item is NonNullable<typeof item> => item !== null)

  const pulls = pullsResult.items
    .map(item => mapPull(item, linked))
    .filter((item): item is NonNullable<typeof item> => item !== null)

  // Resolved against the repository on disk rather than trusted from
  // upstream: see `resolveBaseShas`. A mirror does not hold the commit
  // `base.sha` names, so storing it unchanged imports a pull request whose
  // diff cannot be computed.
  const bases = await resolveBaseShas(resolved.ok ? String(resolved.path) : '', pulls)

  /*
   * The counter first, past the highest number upstream has used.
   *
   * Only `ImportRepositoryJob` used to advance it, so on a mirror the counter
   * stayed where the first import left it while upstream kept numbering. The
   * next local issue was then given a number upstream already had, and the
   * sync after that either overwrote it or ran into the unique index on every
   * run. Before the writes rather than after, so a local issue opened while
   * this sync runs is already numbered past what it is about to write.
   */
  await advanceIssueCounter(repositoryId, highestNumber([...issues, ...pulls]))

  const numbers = await numbersInUse(repositoryId, [...issues, ...pulls].map(item => item.number))

  const written = {
    issues: await writeIssues(issues, repositoryId, numbers),
    pulls: await writePulls(pulls, repositoryId, bases, numbers),
    threads: await writeReviewThreads(commentsResult.items, repositoryId, linked),
    /*
     * The repository's own fields, and the labels and milestones under it.
     *
     * After the issues rather than before, because a label only matters once
     * something wears it, and a failure here must not cost the import that
     * did land. `client.repository()` answers null rather than throwing for
     * the same reason: a mirror whose git data and issues arrived and whose
     * description did not is a working mirror with a stale sentence.
     */
    repository: await writeRepositoryMetadata(client, owner, name, repositoryId, resolved.ok ? String(resolved.path) : ''),
    labels: await writeLabels(client, owner, name, repositoryId),
  }

  if (!failure) {
    try {
      const { syncMirrorConversations } = await import('./ImportRepositoryJob')
      await syncMirrorConversations(client, owner, name, repositoryId, since)
    }
    catch (error) {
      failure = { error: error instanceof Error ? error.message : String(error) }
    }
  }

  // A sync is the largest single change to a repository's issue count there
  // is - a mirror arrives with hundreds at once, and the upstream closes
  // some of them between one run and the next. Without this the repository
  // read `0 open issues` no matter how many it had just imported.
  await recountOpenIssues(repositoryId)

  if (failure) {
    const failures = await recordFailure(mirrorId, failure.error)

    dispatch('mirror:metadata-failed', { mirrorId, repositoryId, error: failure.error, written })

    return {
      ok: false,
      reason: failure.error,
      written,
      retryInSeconds: metadataBackoffSeconds(failures),
    }
  }

  // Numbers upstream used that a local row of the other kind already holds.
  // The sync succeeded and they were left alone, but an operator has to hear
  // about them: the checkpoint moves on, and they will not be retried until
  // upstream changes them.
  const conflicts = [...written.issues.conflicts, ...written.pulls.conflicts]
  const note = conflicts.length > 0
    ? `Not mirrored, the number is already used here: ${conflicts.slice(0, 20).map(number => `#${number}`).join(', ')}${conflicts.length > 20 ? ` and ${conflicts.length - 20} more` : ''}`
    : null

  await db
    .updateTable('repository_mirrors')
    .set({ last_metadata_sync_at: new Date().toISOString(), metadata_checkpoint_at: startedAt, metadata_error: note, metadata_failure_count: 0 })
    .where('id', '=', mirrorId)
    .execute()

  dispatch('mirror:metadata-synced', { mirrorId, repositoryId, written, issueNumbers: issues.map(issue => issue.number), pullNumbers: pulls.map(pull => pull.number) })

  return { ok: true, written }
}

/**
 * Note a failed sync on the mirror, and answer how many have failed in a row.
 *
 * The timestamp moves even though the sync fell short. Whatever landed still
 * counts as progress, and the retry interval is measured from it: without it a
 * mirror that always fails on its last page would re-import everything before
 * it on every single sweep. The checkpoint does not move, so the next sync
 * that works reads everything since the last one that did.
 */
async function recordFailure(mirrorId: number, error: string | null): Promise<number> {
  const row = await db
    .selectFrom('repository_mirrors')
    .select(['metadata_failure_count'])
    .where('id', '=', mirrorId)
    .executeTakeFirst()

  const failures = Number(row?.metadata_failure_count ?? 0) + 1

  await db
    .updateTable('repository_mirrors')
    .set({
      metadata_error: error,
      metadata_failure_count: failures,
      last_metadata_sync_at: new Date().toISOString(),
    })
    .where('id', '=', mirrorId)
    .execute()

  return failures
}

/**
 * GitHub logins mapped to local user ids, lowercased.
 *
 * Only accounts a user has actually linked appear here. An unlinked login is
 * shown by name and attributed to nobody: two people with the same handle on
 * two hosts is ordinary, and putting words in someone's mouth is not a bug you
 * can apologise your way out of.
 */
async function linkedAccounts(): Promise<Map<string, number>> {
  const rows = await db
    .selectFrom('users')
    .select(['id', 'github_username'])
    // `whereNotNull` rather than `where(col, 'is not', null)`: the latter binds
    // the null as a parameter and Postgres rejects `IS NOT $1`.
    .whereNotNull('github_username')
    .execute()

  const map = new Map<string, number>()
  for (const row of rows) {
    const login = String(row.github_username ?? '').trim().toLowerCase()
    if (login) map.set(login, Number(row.id))
  }
  return map
}

/**
 * The token for a mirror, by reference.
 *
 * The mirror row stores a name, never a secret: a token copied into the
 * database is a token in every backup and every dump anyone takes of it.
 */
/**
 * The token this mirror uses, from the shared resolver.
 *
 * Delegated rather than duplicated. This function and the git fetch each had
 * their own idea of where a credential comes from - except the git one had none
 * at all - and one implementation is what stops them drifting again. It also
 * gains the `_FILE` form for free, which is what an operator with a secret
 * manager already produces.
 */
async function resolveToken(credentialRef: string | null | undefined): Promise<string | null> {
  const { mirrorToken } = await import('../Actions/Mirror/credentials')

  return await mirrorToken(credentialRef)
}

/** The highest issue or pull request number in a batch, or zero. */
export function highestNumber(items: readonly { number: number }[]): number {
  return items.reduce((top, item) => Math.max(top, Number(item.number) || 0), 0)
}

/** Rows already holding one of the numbers a sync is about to write. */
export interface NumbersInUse {
  issues: Map<number, { id: number, isPullRequest: boolean, externalId?: string | null }>
  pulls: Map<number, { id: number, externalId?: string | null }>
}

/**
 * What to insert, what to update, and what to leave alone.
 *
 * Issues and pull requests share one number space, and both tables have to be
 * consulted. The old plan looked only in the table it was writing, so an
 * upstream issue #501 beside a local pull request #501 was inserted as a second
 * #501, and an `issues` row standing in for a pull request (`is_pull_request`)
 * made the insert hit the unique index and fail the sync on every run after.
 * A number held by the other kind is a conflict: skipped and reported, never
 * overwritten.
 *
 * A same-kind row is the same item when it carries the same upstream id
 * (`external_id`). One carrying a different upstream id is somebody else's
 * #501 and is a conflict, not a row to overwrite. One carrying none predates
 * the column - every mirrored row did until December 2026 - and is adopted:
 * matched by number as before, and given its id by the update, so the next sync
 * matches it properly.
 */
export function planMirrored<T extends { number: number, externalId?: string | null }>(
  kind: 'issue' | 'pull',
  incoming: readonly T[],
  numbers: NumbersInUse,
): { create: T[], update: Array<{ id: number, incoming: T }>, conflicts: number[] } {
  const create: T[] = []
  const update: Array<{ id: number, incoming: T }> = []
  const conflicts: number[] = []

  for (const item of incoming) {
    const issue = numbers.issues.get(item.number)
    const pull = numbers.pulls.get(item.number)

    if (kind === 'issue') {
      if (pull || issue?.isPullRequest || (issue && !sameUpstream(issue.externalId, item.externalId)))
        conflicts.push(item.number)
      else if (issue)
        update.push({ id: issue.id, incoming: item })
      else
        create.push(item)

      continue
    }

    if ((issue && !issue.isPullRequest) || (pull && !sameUpstream(pull.externalId, item.externalId)))
      conflicts.push(item.number)
    else if (pull)
      update.push({ id: pull.id, incoming: item })
    else
      create.push(item)
  }

  return { create, update, conflicts }
}

/**
 * Whether a row here and an incoming item are the same upstream item.
 *
 * Unknown on either side counts as the same: a row with no id predates the
 * column and is adopted, and an item upstream gave no id for cannot be told
 * apart any better than by its number.
 */
export function sameUpstream(stored: string | null | undefined, incoming: string | null | undefined): boolean {
  if (stored === null || stored === undefined || stored === '')
    return true
  if (incoming === null || incoming === undefined || incoming === '')
    return true

  return String(stored) === String(incoming)
}

/**
 * The rows holding the numbers this sync carries, and only those.
 *
 * Every number in the repository used to be read on every incremental sync -
 * for each of the issues and pull requests passes - when the sync names a
 * handful. Chunked, because an initial sync carries thousands and an `IN` list
 * that long is a statement some drivers refuse.
 */
async function numbersInUse(repositoryId: number, wanted: readonly number[]): Promise<NumbersInUse> {
  const result: NumbersInUse = { issues: new Map(), pulls: new Map() }
  const unique = [...new Set(wanted.filter(number => Number.isFinite(number) && number > 0))]

  for (const chunk of chunks(unique, 500)) {
    const issueRows = await db
      .selectFrom('issues')
      .select(['id', 'number', 'is_pull_request', 'external_id'])
      .where('repository_id', '=', repositoryId)
      .where('number', 'in', chunk)
      .execute()

    for (const row of issueRows) {
      result.issues.set(Number(row.number), {
        id: Number(row.id),
        isPullRequest: Boolean(Number(row.is_pull_request)),
        externalId: row.external_id === null || row.external_id === undefined ? null : String(row.external_id),
      })
    }

    const pullRows = await db
      .selectFrom('pull_requests')
      .select(['id', 'number', 'external_id'])
      .where('repository_id', '=', repositoryId)
      .where('number', 'in', chunk)
      .execute()

    for (const row of pullRows) {
      result.pulls.set(Number(row.number), {
        id: Number(row.id),
        externalId: row.external_id === null || row.external_id === undefined ? null : String(row.external_id),
      })
    }
  }

  return result
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []

  for (let index = 0; index < items.length; index += size)
    out.push(items.slice(index, index + size))

  return out
}

async function writeIssues(present: MappedIssue[], repositoryId: number, numbers: NumbersInUse) {
  if (present.length === 0) return { created: 0, updated: 0, conflicts: [] as number[] }

  const plan = planMirrored('issue', present, numbers)

  for (const item of plan.create)
    await db.insertInto('issues').values(issueRow(item, repositoryId) as any).execute()

  for (const { id, incoming } of plan.update)
    await db.updateTable('issues').set(issueRow(incoming, repositoryId) as any).where('id', '=', id).execute()

  return { created: plan.create.length, updated: plan.update.length, conflicts: plan.conflicts }
}

async function writePulls(
  present: MappedPull[],
  repositoryId: number,
  bases: Map<number, string | null>,
  numbers: NumbersInUse,
) {
  if (present.length === 0) return { created: 0, updated: 0, conflicts: [] as number[] }

  const plan = planMirrored('pull', present, numbers)

  for (const item of plan.create) {
    await db.insertInto('pull_requests')
      .values(pullRow(item, repositoryId, bases.get(item.number)) as any)
      .execute()
  }

  for (const { id, incoming } of plan.update) {
    await db.updateTable('pull_requests')
      .set(pullRow(incoming, repositoryId, bases.get(incoming.number)) as any)
      .where('id', '=', id)
      .execute()
  }

  return { created: plan.create.length, updated: plan.update.length, conflicts: plan.conflicts }
}

/**
 * Import review comments as threads hanging off their pull requests.
 *
 * Threads are rebuilt rather than read: GitHub models one as a root comment
 * plus replies pointing at it, and the shape only exists once those pointers
 * are followed.
 */
async function writeReviewThreads(
  rawComments: any[],
  repositoryId: number,
  linked: Map<string, number>,
) {
  if (rawComments.length === 0) return { created: 0, updated: 0 }

  // Only the pull requests these comments name, rather than every one in the
  // repository on every sync.
  const referenced = [...new Set(rawComments.map(raw => pullNumberOf(raw)).filter((n): n is number => n !== null))]
  const pullIdByNumber = new Map<number, number>()

  for (const chunk of chunks(referenced, 500)) {
    const pullRows = await db
      .selectFrom('pull_requests')
      .select(['id', 'number'])
      .where('repository_id', '=', repositoryId)
      .where('number', 'in', chunk)
      .execute()

    for (const row of pullRows)
      pullIdByNumber.set(Number(row.number), Number(row.id))
  }

  // Group by pull request first, because a thread never spans two of them and
  // building threads across the whole repository at once would let a reply id
  // collide with a root id from a different conversation.
  const byPull = new Map<number, any[]>()
  for (const raw of rawComments) {
    const number = pullNumberOf(raw)
    if (number === null) continue

    const pullId = pullIdByNumber.get(number)
    // A comment on a pull request that was not imported has nowhere to hang.
    // It is skipped rather than dropped silently: the next sync, once the pull
    // request is in, picks it up.
    if (pullId === undefined) continue

    const list = byPull.get(pullId) ?? []
    list.push(raw)
    byPull.set(pullId, list)
  }

  /*
   * The threads and their comments already here, read once for every pull
   * request in this batch.
   *
   * This used to be a thread lookup and a comment query per thread, and the
   * thread lookup matched `external_id` across every repository on the
   * instance - so two mirrors of one upstream found each other's threads and
   * the second rewrote the first's `pull_request_id`. Keyed by pull request
   * now, the way `ImportRepositoryJob` keys them.
   */
  const threadIds = new Map<string, number>()

  for (const chunk of chunks([...byPull.keys()], 500)) {
    const rows = await db
      .selectFrom('review_threads')
      .select(['id', 'pull_request_id', 'external_id'])
      .where('pull_request_id', 'in', chunk)
      .execute()

    for (const row of rows) {
      if (row.external_id !== null && row.external_id !== undefined)
        threadIds.set(`${Number(row.pull_request_id)}:${Number(row.external_id)}`, Number(row.id))
    }
  }

  const commentsByThread = new Map<number, Map<number, { id: number }>>()

  for (const chunk of chunks([...new Set(threadIds.values())], 500)) {
    const rows = await db
      .selectFrom('review_comments')
      .select(['id', 'review_thread_id', 'external_id'])
      .where('review_thread_id', 'in', chunk)
      .execute()

    for (const row of rows) {
      if (row.external_id === null || row.external_id === undefined) continue

      const threadId = Number(row.review_thread_id)
      const map = commentsByThread.get(threadId) ?? new Map<number, { id: number }>()
      map.set(Number(row.external_id), { id: Number(row.id) })
      commentsByThread.set(threadId, map)
    }
  }

  let created = 0
  let updated = 0

  for (const [pullId, raws] of byPull) {
    const mapped = raws
      .map(raw => mapReviewComment(raw, linked))
      .filter((c): c is NonNullable<typeof c> => c !== null)

    for (const thread of buildThreads(mapped)) {
      const row = threadRow(thread, pullId, repositoryId)
      if (!row) continue

      const existingThread = threadIds.get(`${pullId}:${Number(row.external_id)}`)

      let threadId: number
      if (existingThread !== undefined) {
        threadId = existingThread
        await db.updateTable('review_threads').set(row as any).where('id', '=', threadId).execute()
      }
      else {
        const inserted = await db
          .insertInto('review_threads')
          .values(row as any)
          .returning(['id'])
          .executeTakeFirst()
        threadId = Number(inserted?.id)
      }

      if (!Number.isFinite(threadId)) continue

      const plan = planByExternalId(thread, commentsByThread.get(threadId) ?? new Map())

      for (const comment of plan.create) {
        await db.insertInto('review_comments').values(reviewCommentRow(comment, threadId, repositoryId) as any).execute()
        created++
      }

      for (const { id, incoming } of plan.update) {
        await db
          .updateTable('review_comments')
          .set(reviewCommentRow(incoming, threadId, repositoryId) as any)
          .where('id', '=', id)
          .execute()
        updated++
      }
    }
  }

  return { created, updated }
}

/**
 * The repository's description, topics, visibility and default branch.
 *
 * **Only fields the mirror owns.** A repository that is a mirror is a copy, so
 * upstream is authoritative for what it says about itself - but overwriting
 * `name` would move its URL under readers who have it bookmarked, and
 * overwriting `visibility` upward would publish a repository somebody
 * deliberately made private here. Visibility follows upstream only in the safe
 * direction: public upstream never forces public here.
 *
 * Returns what changed rather than a boolean, so a sync that adjusted nothing
 * reads as such in the job's result instead of as a write that happened.
 */
async function writeRepositoryMetadata(
  client: GitHubClient,
  owner: string,
  name: string,
  repositoryId: number,
  diskPath: string,
): Promise<{ updated: string[] }> {
  const mapped = mapRepository(await client.repository(owner, name))
  if (!mapped)
    return { updated: [] }

  const current = await db
    .selectFrom('repositories')
    .select(['id', 'description', 'homepage', 'visibility', 'default_branch', 'is_archived'])
    .where('id', '=', repositoryId)
    .executeTakeFirst()

  if (!current)
    return { updated: [] }

  const changes: Record<string, unknown> = {}

  if (mapped.description !== String(current.description ?? ''))
    changes.description = mapped.description

  /*
   * The homepage follows upstream too, and is cleared when upstream clears it -
   * unlike visibility below, because a link to a site that no longer exists is
   * not a disclosure, it is a dead link the mirror is repeating.
   *
   * `mapRepository` has already put it through `usableHomepage`, so a value
   * this writes has been through the same allowlist the settings form goes
   * through. A mirror must not be a way past a rule the form enforces.
   */
  if ((mapped.homepage ?? '') !== String(current.homepage ?? ''))
    changes.homepage = mapped.homepage

  /*
   * The default branch follows upstream, which is the point of this box: a
   * repository that renamed `master` to `main` shows the wrong branch here
   * forever otherwise, and every link into the code browser lands on a ref
   * that no longer moves.
   */
  if (mapped.defaultBranch && mapped.defaultBranch !== String(current.default_branch ?? ''))
    changes.default_branch = mapped.defaultBranch

  if (mapped.archived !== Boolean(current.is_archived))
    changes.is_archived = mapped.archived

  /*
   * Private upstream makes it private here. The reverse is deliberately not
   * done: somebody may have mirrored a public repository into a private one on
   * purpose, and a sync that publishes it because upstream is public would be
   * a disclosure performed by a background job.
   */
  if (mapped.visibility === 'private' && String(current.visibility) !== 'private')
    changes.visibility = 'private'

  if (Object.keys(changes).length > 0) {
    await db
      .updateTable('repositories')
      .set(changes)
      .where('id', '=', repositoryId)
      .execute()
  }

  // Git clients read symbolic HEAD, independently of the database's default.
  // Repair it even when the database already names the right branch.
  if (mapped.defaultBranch) {
    const { isSafeRef, runGit } = await import('../Actions/Git/git')
    if (!isSafeRef(mapped.defaultBranch))
      throw new Error('The upstream default branch is not supported')
    const head = await runGit(diskPath, ['symbolic-ref', 'HEAD', `refs/heads/${mapped.defaultBranch}`], { priority: 'background' })
    if (!head.ok)
      throw new Error('The mirrored default branch could not be updated in Git')
  }

  await writeTopics(mapped.topics, repositoryId)

  return { updated: Object.keys(changes) }
}

/**
 * Topics, as the set upstream has.
 *
 * Replaced rather than merged, because topics are a set and a topic removed
 * upstream should disappear here - the alternative is a mirror that only ever
 * accumulates, and a repository that was once tagged `deprecated` wearing it
 * forever.
 */
async function writeTopics(topics: string[], repositoryId: number): Promise<void> {
  const existing = await db
    .selectFrom('repo_topics')
    .select(['id', 'topic'])
    .where('repository_id', '=', repositoryId)
    .execute()

  const have = new Set(existing.map(row => String(row.topic)))
  const want = new Set(topics)

  const gone = existing.filter(row => !want.has(String(row.topic))).map(row => Number(row.id))
  if (gone.length > 0)
    await db.deleteFrom('repo_topics').where('id', 'in', gone).execute()

  for (const topic of topics) {
    if (have.has(topic))
      continue

    try {
      await db.insertInto('repo_topics').values({ repository_id: repositoryId, topic }).execute()
    }
    catch {
      // The unique index on (repository_id, topic) is the authority. A race
      // with another sync of the same repository is not worth failing over.
    }
  }
}

/**
 * Labels, matched by name.
 *
 * Name rather than upstream id, because a label's identity here *is* its name -
 * that is what an issue references and what a reader filters by. Matching on id
 * would create a second `bug` the first time somebody recreated it upstream.
 *
 * Nothing is deleted, for the reason `planByNumber` gives: a label removed
 * upstream is usually still worn by issues here, and removing it would strip
 * them to tidy up.
 */
async function writeLabels(
  client: GitHubClient,
  owner: string,
  name: string,
  repositoryId: number,
): Promise<{ created: number, updated: number }> {
  const result = await client.labels(owner, name)

  const incoming = result.items
    .map(item => mapLabel(item))
    .filter((item): item is NonNullable<typeof item> => item !== null)

  if (incoming.length === 0)
    return { created: 0, updated: 0 }

  const existing = await db
    .selectFrom('repository_labels')
    .select(['id', 'name', 'color', 'description'])
    .where('repository_id', '=', repositoryId)
    .execute()

  const byName = new Map(existing.map(row => [String(row.name).toLowerCase(), row]))

  let created = 0
  let updated = 0

  for (const label of incoming) {
    const found = byName.get(label.name.toLowerCase())

    if (!found) {
      try {
        await db.insertInto('repository_labels').values({
          repository_id: repositoryId,
          name: label.name,
          color: label.color,
          description: label.description,
        }).execute()
        created++
      }
      catch {
        // Raced with another sync. The row exists either way, which is the
        // desired state.
      }
      continue
    }

    if (String(found.color) === label.color && String(found.description ?? '') === label.description)
      continue

    await db
      .updateTable('repository_labels')
      .set({ color: label.color, description: label.description })
      .where('id', '=', Number(found.id))
      .execute()

    updated++
  }

  return { created, updated }
}
