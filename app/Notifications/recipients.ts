/**
 * Who hears about something, and why.
 *
 * Subscription is implicit - opening, commenting on, being mentioned in, or
 * being assigned to something subscribes you - so this reads the subscriptions
 * rather than asking anybody to have opted in. The `reason` on each row is
 * carried through to the notification, because "you are receiving this because
 * you commented" is the sentence people act on when they want less mail.
 * Without it the only response available is muting everything, which is what
 * people do.
 *
 * Four sources, combined by `combineRecipients`:
 *
 * - **The thread's subscriptions**, filtered to the reasons the event is worth
 *   sending for (`reasonsFor`).
 * - **The repository's watchers.** A watch at `all` hears every event a
 *   watcher is meant to hear; a watch at `ignore` silences everything but what
 *   is addressed to that person. Neither was read before: `all` watchers never
 *   heard a pull request open, and `ignore` suppressed nothing.
 * - **People addressed directly**: a requested reviewer, a new assignee, an
 *   `@mention`.
 * - Minus **the actor**, unconditionally.
 *
 * And then the rule that has to hold for every one of them: **nobody hears
 * about a repository they cannot read.** Checked here, at notify time, through
 * the same `canOnRepository` the git wire and the pages use. A subscription or
 * a watch outlives access - somebody removed as a collaborator keeps both rows,
 * and a repository made private keeps every watcher it had while public - and
 * an `@handle` names whoever the author typed. Each of those used to get a
 * notification naming the repository, the issue and its title.
 */

import type { NotificationEvent, SubscriptionReason } from './definitions'
import { REASONS } from '../Actions/Notification/recipients'
import { reasonsFor } from './definitions'

export interface Recipient {
  userId: number
  /** Why they are hearing about it, for the sentence in the interface. */
  reason: SubscriptionReason
}

/**
 * The most people one comment can mention and notify.
 *
 * A mention reaches somebody whether or not they follow the thread, which is
 * the point of it and also what makes it a way to send mail to a list of
 * strangers. Fifty is more than any real conversation names; past it, the
 * rest are linked in the rendered text and not notified.
 */
export const MENTION_LIMIT = 50

/**
 * Reasons that reach a person even through an `ignore` watch or an explicit
 * unsubscribe: somebody asked *them*, by name, to do something. Ignoring a
 * repository is a statement about its noise, not about the review somebody is
 * now blocked on, and the request would otherwise exist only on a page they
 * have stopped opening.
 *
 * A mention is not one of these. Being named in passing is exactly the noise
 * an `ignore` or an unsubscribe is for, and `WatchAction` stores `ignore` as a
 * row precisely so it survives a mention.
 */
const DIRECTED: ReadonlySet<SubscriptionReason> = new Set(['review_requested', 'assigned'])

/** A repository, as the read check needs it. */
export interface RepositoryForAccess {
  id: number
  owner_type: 'user' | 'organization'
  owner_id: number
  visibility: string
}

export interface RecipientFacts {
  /** What the event is worth sending for, from `reasonsFor`. */
  allowed: 'all' | readonly SubscriptionReason[]
  actorId: number
  /** Live subscriptions to the thread, already filtered to `allowed`. */
  subscribed: ReadonlyArray<{ userId: number, reason: string }>
  /** People who explicitly unsubscribed from this thread. */
  unsubscribed: ReadonlySet<number>
  /** Watchers of the repository at `all`. */
  watchingAll: readonly number[]
  /** Watchers of the repository at `ignore`. */
  ignoring: ReadonlySet<number>
  reviewRequested?: readonly number[]
  assigned?: readonly number[]
  mentioned?: readonly number[]
}

function rank(reason: string): number {
  const at = (REASONS as readonly string[]).indexOf(reason)

  return at < 0 ? REASONS.length : at
}

function isReason(reason: string): reason is SubscriptionReason {
  return (REASONS as readonly string[]).includes(reason)
}

/**
 * Everybody who should hear about this event, and the strongest reason each
 * one has. Pure, so the combinations are testable without a database.
 *
 * Access is not decided here: the caller filters the result to people who can
 * read the repository, because that is a database question.
 */
export function combineRecipients(facts: RecipientFacts): Map<number, SubscriptionReason> {
  const byUser = new Map<number, SubscriptionReason>()

  const offer = (userId: number, reason: SubscriptionReason): void => {
    if (!Number.isInteger(userId) || userId <= 0 || userId === facts.actorId)
      return

    const directed = DIRECTED.has(reason)

    // An explicit unsubscribe is final for everything that is not addressed to
    // them by name. The subscription query already leaves those rows out; this
    // is what stops a mention or a watch from bringing them back.
    if (!directed && facts.unsubscribed.has(userId))
      return

    if (!directed && facts.ignoring.has(userId))
      return

    const held = byUser.get(userId)
    if (held === undefined || rank(reason) < rank(held))
      byUser.set(userId, reason)
  }

  for (const row of facts.subscribed) {
    if (isReason(row.reason))
      offer(row.userId, row.reason)
  }

  // A watcher at `all` hears what a watcher is meant to hear and no more: a
  // pull request opening, not every comment on it. `reasonsFor` already says
  // which events those are.
  if (facts.allowed !== 'all' && facts.allowed.includes('watching')) {
    for (const userId of facts.watchingAll)
      offer(userId, 'watching')
  }

  for (const userId of (facts.mentioned ?? []).slice(0, MENTION_LIMIT))
    offer(userId, 'mentioned')

  for (const userId of facts.assigned ?? [])
    offer(userId, 'assigned')

  for (const userId of facts.reviewRequested ?? [])
    offer(userId, 'review_requested')

  return byUser
}

/** The repository row the read check needs, or null when it is gone. */
export async function repositoryForAccess(repositoryId: number | null | undefined): Promise<RepositoryForAccess | null> {
  const id = Number(repositoryId)
  if (!Number.isInteger(id) || id <= 0)
    return null

  const row: any = await db
    .selectFrom('repositories')
    .select(['id', 'owner_type', 'owner_id', 'visibility'])
    .where('id', '=', id)
    .executeTakeFirst()

  if (!row)
    return null

  return {
    id: Number(row.id),
    owner_type: String(row.owner_type) === 'organization' ? 'organization' : 'user',
    owner_id: Number(row.owner_id),
    visibility: String(row.visibility),
  }
}

/**
 * Of these people, the ones who may read this repository.
 *
 * Through `mayRead`, which is `permissionOn` plus `canOnRepository` - the one
 * answer to "may this person read this" in the codebase. A public repository
 * answers without a query per person, which is the common case. A private one
 * costs a permission read per candidate, run a few at a time; the candidates
 * are a thread's participants, its watchers, and at most `MENTION_LIMIT`
 * mentions, and the alternative is telling a stranger what the thread says.
 *
 * A repository that no longer exists has no readers.
 */
export async function readersAmong(repository: RepositoryForAccess | null, userIds: readonly number[]): Promise<Set<number>> {
  const ids = [...new Set(userIds)].filter(id => Number.isInteger(id) && id > 0)
  if (!repository || ids.length === 0)
    return new Set()

  if (repository.visibility === 'public')
    return new Set(ids)

  // Imported here rather than at the top so the pure half of this file can be
  // loaded without the permission module's graph.
  const { mayRead } = await import('../Actions/Search/visibility')
  const readers = new Set<number>()

  for (let start = 0; start < ids.length; start += 8) {
    const batch = ids.slice(start, start + 8)
    const answers = await Promise.all(batch.map(id => mayRead(repository as any, id)))
    batch.forEach((id, index) => {
      if (answers[index])
        readers.add(id)
    })
  }

  return readers
}

/**
 * Everybody who should hear about this event, with why.
 *
 * The `reasons` filter is applied in SQL rather than after, so a busy thread
 * does not load every subscription to discard most of them on a comment.
 */
export async function recipientsFor(options: {
  event: NotificationEvent
  subjectType: 'issue' | 'pull_request' | 'repository'
  subjectId: number
  actorId: number
  /** The repository the subject is in. Loaded when not given. */
  repositoryId?: number
  repository?: RepositoryForAccess | null
  /** A requested reviewer, whatever they are subscribed to. */
  addressed?: number[]
  /** New assignees. */
  assigned?: number[]
  /** People `@mentioned` in what was just written. */
  mentioned?: number[]
}): Promise<Recipient[]> {
  const allowed = reasonsFor(options.event)

  const repository = options.repository !== undefined
    ? options.repository
    : await repositoryForAccess(options.subjectType === 'repository' ? options.subjectId : options.repositoryId)

  // Nobody reads a repository that is not there, so nobody is told about it.
  if (!repository)
    return []

  let subscribed: any[] = []
  if (allowed === 'all' || allowed.length > 0) {
    let query = db
      .selectFrom('notification_subscriptions')
      .select(['user_id', 'reason'])
      .where('subject_type', '=', options.subjectType)
      .where('subject_id', '=', options.subjectId)
      // `unsubscribed` is a row rather than a deletion, so it has to be read.
      .where('unsubscribed', '=', false)

    if (allowed !== 'all')
      query = query.where('reason', 'in', [...allowed])

    subscribed = await query.execute()
  }

  // The few who opted out of this thread, so a mention or a watch cannot bring
  // them back. Read in full rather than per candidate: it is the short list.
  const optedOut: any[] = await db
    .selectFrom('notification_subscriptions')
    .select(['user_id'])
    .where('subject_type', '=', options.subjectType)
    .where('subject_id', '=', options.subjectId)
    .where('unsubscribed', '=', true)
    .execute()

  const watches: any[] = await db
    .selectFrom('watches')
    .select(['user_id', 'subscription'])
    .where('repository_id', '=', repository.id)
    .where('subscription', 'in', ['all', 'ignore'])
    .execute()

  const combined = combineRecipients({
    allowed,
    actorId: options.actorId,
    subscribed: subscribed.map(row => ({ userId: Number(row.user_id), reason: String(row.reason) })),
    unsubscribed: new Set(optedOut.map(row => Number(row.user_id))),
    watchingAll: watches.filter(row => String(row.subscription) === 'all').map(row => Number(row.user_id)),
    ignoring: new Set(watches.filter(row => String(row.subscription) === 'ignore').map(row => Number(row.user_id))),
    reviewRequested: options.addressed,
    assigned: options.assigned,
    mentioned: options.mentioned,
  })

  if (combined.size === 0)
    return []

  // Anybody whose account has gone is not a recipient.
  const live: any[] = await db
    .selectFrom('users')
    .select(['id'])
    .where('id', 'in', [...combined.keys()])
    .execute()

  const readers = await readersAmong(repository, live.map(row => Number(row.id)))

  // A mute is *not* applied here. It decides delivery, not existence: the
  // inbox still records a muted notification, marked muted, and the job that
  // sends email and push drops it there (`app/Actions/Notification/delivery.ts`).
  return [...combined.entries()]
    .filter(([userId]) => readers.has(userId))
    .map(([userId, reason]) => ({ userId, reason }))
    .sort((a, b) => rank(a.reason) - rank(b.reason) || a.userId - b.userId)
}

/**
 * Subscribe somebody to a subject, if they are not already.
 *
 * Called when they do the thing that implies it: open, comment, get assigned,
 * get mentioned. Never overwrites an existing row - the first reason is the
 * truest one, and an update would also quietly clear an `unsubscribed`
 * somebody set deliberately.
 */
export async function subscribe(options: {
  userId: number
  subjectType: 'issue' | 'pull_request' | 'repository'
  subjectId: number
  reason: SubscriptionReason
}): Promise<void> {
  if (!options.userId || !options.subjectId)
    return

  const existing = await db
    .selectFrom('notification_subscriptions')
    .select(['id'])
    .where('user_id', '=', options.userId)
    .where('subject_type', '=', options.subjectType)
    .where('subject_id', '=', options.subjectId)
    .executeTakeFirst()

  if (existing)
    return

  // Or ignore: two events subscribing the same person at once both find no
  // row, and the unique index on (user, subject) lets exactly one write it.
  await db.insertOrIgnore('notification_subscriptions', {
    user_id: options.userId,
    subject_type: options.subjectType,
    subject_id: options.subjectId,
    reason: options.reason,
    unsubscribed: false,
  })
}
