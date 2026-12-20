import type { AuthenticatedToken } from '../Tokens/authenticate'
import type { QueueEntry } from './queue'
import { Action } from '@stacksjs/actions'
import { tokenAllows, tokenReaches } from '../../TokenScopes'
import { currentUser } from '../Identity/lookup'
import { presentsAccessToken } from '../Tokens/guard'
import { reviewQueue, waitingReason } from './queue'

/**
 * What is waiting on you, as data.
 *
 * `reviewQueue` has existed since the review queue was built and exactly one
 * caller reads it: `resources/views/reviews.stx`. That is the parity gap this
 * phase calls a bug rather than a design decision - the interface reaches
 * something the API cannot, so an agent asking the single most useful question
 * a reviewing agent has ("what should I look at?") had to either scrape the page
 * or reconstruct the ordering itself.
 *
 * The ordering is the valuable part and the part worth *not* re-deriving. It
 * weighs how long something has waited against whether the reader is blocking
 * it, and an agent that sorted by `created_at` would produce a plausible list
 * that is not the same list - which is worse than no endpoint, because it looks
 * right.
 *
 * Always the caller's own queue. There is no parameter naming somebody else,
 * so there is no check to forget.
 */
export default new Action({
  name: 'ReviewQueue',
  description: 'Pull requests waiting on the authenticated user',
  method: 'GET',

  async handle(request: RequestInstance) {
    const user = await currentUser(request)
    if (!user)
      return response.json({ error: 'Unauthenticated' }, 401)

    /*
     * One clock for the whole answer.
     *
     * The ordering, the ages and the sentences all read it, and taking it once
     * is what stops a list ordered against one instant being described against
     * another - "waiting 3 days" ranked below "waiting 2 days", which reads as
     * a broken sort rather than as two `Date.now()` calls.
     */
    const now = Date.now()
    const queue = await reviewQueue(user.id, now)

    /*
     * Narrowed to the token's reach, when a token asked.
     *
     * The MCP server's `review_queue` tool calls this with the agent's token,
     * and the queue is built from everything the *account* can see - so a
     * token issued for one repository read titles, authors and ages from
     * every repository its owner reviews in. Filtered rather than refused,
     * because "what should I look at in the repositories I was given" is
     * exactly the question an agent holding a narrow token should be able to
     * ask. The same two checks `authorizeRepository` applies to reading one
     * pull request: the repository is in reach, and the token may read it.
     */
    const token = await presentsAccessToken(request)
    if (token === 'rejected')
      return response.json({ error: 'Unauthenticated' }, 401)

    const waitingOnYou = token ? await withinReach(queue.waitingOnYou, token) : queue.waitingOnYou
    const waitingOnOthers = token ? await withinReach(queue.waitingOnOthers, token) : queue.waitingOnOthers

    const describe = (entry: Awaited<ReturnType<typeof reviewQueue>>['waitingOnYou'][number]) => ({
      ...entry,
      // The sentence the page shows, computed here rather than left to the
      // caller: a client deriving its own would drift from the order it was
      // handed.
      reason: waitingReason(entry, now),
    })

    return response.json({
      /*
       * Two lists, kept apart, because they are two questions.
       *
       * "What is blocked on me" is work; "what of mine is blocked on somebody
       * else" is a status. Flattening them into one array with a flag would
       * make the common case - an agent asking what to review - a filter that
       * every caller has to remember to apply.
       */
      waiting_on_you: waitingOnYou.map(describe),
      waiting_on_others: waitingOnOthers.map(describe),
      count: waitingOnYou.length,
    })
  },
})

/** The entries whose repository this token reaches and may read. */
async function withinReach(entries: readonly QueueEntry[], token: AuthenticatedToken): Promise<QueueEntry[]> {
  if (entries.length === 0 || !tokenAllows(token.grants, 'repository:read'))
    return []

  const rows: any[] = await db
    .selectFrom('pull_requests')
    .innerJoin('repositories', 'repositories.id', '=', 'pull_requests.repository_id')
    .select(['pull_requests.id as pull_request_id', 'repositories.id as id', 'repositories.owner_type as owner_type', 'repositories.owner_id as owner_id'])
    .where('pull_requests.id', 'in', entries.map(entry => entry.pullRequestId))
    .execute()

  const reachable = new Set(rows
    .filter(row => tokenReaches(token.reach, {
      id: Number(row.id),
      owner_type: String(row.owner_type) === 'organization' ? 'organization' : 'user',
      owner_id: Number(row.owner_id),
    }))
    .map(row => Number(row.pull_request_id)))

  return entries.filter(entry => reachable.has(entry.pullRequestId))
}
