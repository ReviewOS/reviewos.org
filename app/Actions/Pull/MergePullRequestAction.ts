import { Action } from '@stacksjs/actions'
import { syncIssueRow } from './issueRow'
import { schema } from '@stacksjs/validation'
import { closingTargets, withoutSelf } from '../Issue/closing'
import { runGit } from '../Git/git'
import { performMerge } from './apply'
import { mergeIdentity } from './mergeIdentity'
import { repositoryPath } from '../Git/storage'
import { authorizeRepository } from '../Repo/authorize'
import { recountOpenIssues } from '../Repo/counters'
import { updateWhereIn } from '../Support/rows'
import { approvalsSatisfied, machineAccountsAmong } from './anchoring'
import { allowedStrategies, defaultStrategy, isMergeStrategy, mayDeleteHeadBranch, mergeBlockers, mergeCommitMessage, retargetStack } from './merge'
import { requirementsSatisfied, statusAsRun } from '../Checks/status'
import { isBehindBase } from './mergeability'
import { protectionFor } from './branchProtection'
import { reviewersWithAuthority } from './reviewAuthority'
import { pushActorFor } from '../Git/access'
import { auditEvent } from '../../Audit/events'
import { auditFrom } from '../Git/audit'
import { isNotFalse, isTrue } from '../Support/sql'
import { rulesFor } from '../Git/protection'
import { refuse } from '../Support/forge'

/**
 * Merge a pull request.
 *
 * The order matters: every rule is checked before git is touched, and the row
 * is only marked merged once git has said the ref moved. A row that says merged
 * when the branch did not move is the one inconsistency nobody can repair by
 * hand afterwards, because the pull request will not offer to merge again.
 */
export default new Action({
  name: 'MergePullRequest',
  description: 'Merge an open pull request',
  method: 'POST',

  /*
   * Declared here so the reference lists them and the validator enforces them
   * from the same object. Read against the handler rather than the field name:
   * a declared rule is enforced, so a wrong one turns an ordinary request into
   * a 422 - which is how `assignees: string` broke assigning somebody.
   */
  validations: {
    owner: { rule: schema.string().required() },
    repo: { rule: schema.string() },
    repository: { rule: schema.string() },
    number: { rule: schema.number().required() },
    strategy: { rule: schema.enum(['merge', 'squash', 'rebase']) },
    subject: { rule: schema.string() },
    body_text: { rule: schema.string() },
    // The head the caller reviewed. When given, the merge lands only that.
    sha: { rule: schema.string() },
  },

  responses: {
    200: { description: 'Merged, with the sha it landed as.' },
    401: { description: 'Unauthenticated.' },
    403: { description: 'Merging needs write access, and a protected branch may need more than that.' },
    409: { description: 'The merge did not apply: a conflict, or a head that moved since the check.' },
    422: { description: 'Unknown strategy, or one this repository does not allow.' },
    404: { description: 'No such repository or pull request, or none this caller may see. A private repository answers this rather than 403, because a 403 confirms it exists.' },
  },

  async handle(request: RequestInstance) {
    const auth = await authorizeRepository(request, 'pull:merge')
    if (!auth.ok)
      return refuse(request, auth.error, auth.status)

    const { repository, user } = auth.context
    if (!user)
      return refuse(request, 'Unauthenticated', 401)

    // The repository's own default when the caller does not name one, so a
    // client that has never heard of the setting still lands branches the way
    // the repository asked to have them landed.
    const strategy = String(request.get('strategy') ?? defaultStrategy(repository as any))
    if (!isMergeStrategy(strategy))
      return refuse(request, 'Unknown merge strategy', 422)

    const number = Number(request.get('number'))
    const pullRequest = await db
      .selectFrom('pull_requests')
      .selectAll()
      .where('repository_id', '=', repository.id)
      .where('number', '=', number)
      .executeTakeFirst()

    if (!pullRequest)
      return refuse(request, 'No such pull request', 404)

    // Every rule whose pattern covers the base, globs included, folded most
    // restrictive first. An exact-name lookup let `release/*` guard pushes and
    // nothing else.
    const protection = await protectionFor(Number(repository.id), String(pullRequest.base_branch))

    // `required_checks` is stored as a JSON array of names. A malformed value
    // must not be read as "no checks required" — that would turn a corrupt
    // setting into a silently weaker branch rule — so it is treated as a rule
    // nothing can satisfy until somebody fixes it.
    let requiredChecks: string[] = []
    let checksUnreadable = false
    try {
      const parsed = JSON.parse(String(protection?.required_checks ?? '[]'))
      if (Array.isArray(parsed))
        requiredChecks = parsed.map(String)
      else
        checksUnreadable = protection !== undefined
    }
    catch {
      checksUnreadable = protection !== undefined
    }

    const rules = {
      requiredApprovals: Number(protection?.required_approvals ?? 0),
      requireThreadsResolved: Boolean(protection?.require_conversation_resolution),
      requireLinearHistory: Boolean(protection?.require_linear_history),
      // From the repository rather than hard-coded. A repository that only
      // allows squashes says so here, and `mergeBlockers` turns it into a
      // sentence rather than a silent substitution.
      allowedStrategies: allowedStrategies(repository as any),
      requiredChecks,
      requireHumanApprovalForAgents: Boolean(protection?.require_human_approval_for_agents),
      requireUpToDate: Boolean(protection?.require_up_to_date),
      restrictedTo: protection?.restrictions ?? [],
      /*
       * Absent reads as bound, never as exempt.
       *
       * A row written before the column existed has null here, and `Boolean`
       * would turn that into `false` - which is the value that hands every
       * administrator a silent exemption from every rule on the instance. So
       * the exemption has to be written down explicitly to exist.
       *
       * `isNotFalse` rather than `!== false`, because MySQL has no boolean and
       * hands this back as `0` - which is not `false`, so the plain comparison
       * would read every exemption on a MySQL instance as bound. See
       * `app/Actions/Support/sql.ts`.
       */
      enforceAdmins: isNotFalse(protection?.enforce_admins),
    }

    const reviews = await db
      .selectFrom('pull_request_reviews')
      .select(['reviewer_id', 'state', 'commit_sha'])
      .where('pull_request_id', '=', Number(pullRequest.id))
      .orderBy('id', 'asc')
      .execute()

    /*
     * The author is asked about alongside the reviewers, in one query.
     *
     * The branch rule needs to know whether the change was written by a
     * machine, and asking separately would be a second round trip for one more
     * id that is already on the row in hand.
     */
    const machineAccounts = await machineAccountsAmong([
      ...reviews.map((review) => Number(review.reviewer_id)),
      Number(pullRequest.author_id),
    ])

    const machineReviewers = machineAccounts

    // Only verdicts from people who could land this themselves move the gate.
    const authoritative = await reviewersWithAuthority(repository as any, reviews.map(review => Number(review.reviewer_id)))

    const readinessReviews = reviews.map((review) => ({
      reviewerId: Number(review.reviewer_id),
      state: String(review.state),
      commitSha: review.commit_sha as string | null,
      machine: machineReviewers.has(Number(review.reviewer_id)),
      binding: authoritative.has(Number(review.reviewer_id)),
    }))

    const approval = approvalsSatisfied({
      reviews: readinessReviews,
      headSha: pullRequest.head_sha as string | null,
      requiredApprovals: rules.requiredApprovals,
      dismissStaleReviews: Boolean(protection?.dismiss_stale_reviews),
      countMachineApprovals: Boolean((repository as any).count_machine_approvals),
    })

    const unresolved = await db
      .selectFrom('review_threads')
      .select(db.fn.count('id').as('count'))
      .where('pull_request_id', '=', Number(pullRequest.id))
      .where('resolved', '=', false)
      .executeTakeFirst()

    const parent = pullRequest.stack_parent_id
      ? await db
          .selectFrom('pull_requests')
          .select(['state'])
          .where('id', '=', Number(pullRequest.stack_parent_id))
          .executeTakeFirst()
      : null

    const checkRuns = requiredChecks.length === 0
      ? []
      : await db
          .selectFrom('check_runs')
          .select(['name', 'status', 'conclusion', 'started_at'])
          .where('repository_id', '=', repository.id)
          .where('head_sha', '=', pullRequest.head_sha)
          .execute()

    /*
     * Statuses as well as runs, because a required check is a *name* and a
     * branch rule cannot know which of the two reporting APIs answers to it.
     * Consulting only `check_runs` meant a repository whose CI posts commit
     * statuses - the older API, and what most existing integrations use - waited
     * forever on a check that had already reported.
     */
    const checkStatuses = requiredChecks.length === 0
      ? []
      : await db
          .selectFrom('commit_statuses')
          .select(['context', 'state', 'created_at'])
          .where('repository_id', '=', repository.id)
          .where('sha', '=', pullRequest.head_sha)
          .execute()

    /*
     * The repository on disk, needed before the blockers rather than after.
     *
     * `require_up_to_date` is a question only git can answer, so the path has
     * to be in hand while the rules are being decided. A repository that is not
     * there is a 404 either way; asking first only moves which of the two
     * answers arrives when both are true.
     */
    const resolved = repositoryPath(String(request.get('owner')), repository.name)
    if (!resolved.ok)
      return refuse(request, 'Repository not found', 404)

    /*
     * Whether the base has moved on since the head last took it.
     *
     * Asked only when a rule turns on the answer. It is a git process per merge
     * attempt, and on a repository with no `require_up_to_date` rule - which is
     * most of them - it would buy nothing.
     */
    const behindBase = protection?.require_up_to_date
      ? await isBehindBase(resolved.path!, `refs/heads/${String(pullRequest.base_branch)}`, String(pullRequest.head_sha))
      : false

    /*
     * Who is merging, for the two rules that turn on it.
     *
     * Loaded only when a rule needs it, for the same reason: it is three
     * queries, and a branch with neither a restriction nor an admin exemption
     * has no use for the answer.
     */
    const mergeActor = protection && (protection.restrictions.length > 0 || !isNotFalse(protection.enforce_admins))
      ? await pushActorFor(repository as any, Number(user.id))
      : null

    const checkResult = requirementsSatisfied(
      [
        ...checkStatuses.map((entry) => statusAsRun(entry)),
        ...checkRuns.map((entry) => ({
          name: String(entry.name),
          status: entry.status,
          conclusion: entry.conclusion,
          startedAt: Date.parse(String(entry.started_at ?? '')) || 0,
        })),
      ],
      requiredChecks,
    )

    // Named rather than inlined, so the audit pass below can ask the same
    // question of the same inputs with one flag changed.
    const candidate = {
      state: pullRequest.state as 'open' | 'closed' | 'merged',
      draft: Boolean(pullRequest.draft),
      mergeable: pullRequest.mergeable_state === 'clean' ? true : pullRequest.mergeable_state === 'dirty' ? false : null,
      stackParent: parent ? { state: parent.state as 'open' | 'closed' | 'merged' } : null,
    }

    const readiness = {
      approvals: approval.approvals,
      blockingReviews: approval.blocking,
      uncountedApprovals: approval.uncounted,
      authorIsMachine: machineAccounts.has(Number(pullRequest.author_id)),
      humanApprovals: approval.human,
      unresolvedThreads: Number(unresolved?.count ?? 0),
      checks: checkResult,
      behindBase,
      actor: mergeActor,
    }

    const blockers = mergeBlockers(candidate, rules, readiness, strategy)

    if (checksUnreadable)
      blockers.push('The required checks for this branch could not be read')

    if (blockers.length > 0)
      return refuse(request, 'This pull request cannot be merged', 409, { body: { blockers } })

    /*
     * A merge that only went through because the rule does not bind admins.
     *
     * Recorded, and only when the exemption changed the answer - re-running the
     * same pure decision as though `enforce_admins` were on is the only way to
     * tell "an admin merged a branch that was ready" from "an admin merged past
     * two missing approvals and a failing check". Recording both would bury the
     * second under the first.
     *
     * Cheap: every input is already in hand, and this asks git and the database
     * nothing at all.
     */
    if (mergeActor?.isAdmin && !isNotFalse(protection?.enforce_admins)) {
      // Scoped so this shows up when the repository's organization owner asks
      // what happened, rather than only when an instance administrator does.
      const scope = {
        repositoryId: Number(repository.id),
        organizationId: String(repository.owner_type) === 'organization' ? Number(repository.owner_id) : null,
      }

      const waived = mergeBlockers(
        candidate,
        { ...rules, enforceAdmins: true },
        readiness,
        strategy,
      )

      if (waived.length > 0) {
        await auditEvent('branch:protection-admin-bypass', {
          subject: { type: 'pull_request', id: Number(pullRequest.id) },
          actorId: Number(user.id),
          ...await auditFrom(request),
          ...scope,
          detail: {
            pattern: (protection?.patterns ?? []).join(', '),
            branch: String(pullRequest.base_branch),
            pull_request: number,
            would_have_refused: waived,
          },
        })
      }
    }

    /*
     * The base as it is now, not as the row remembers it.
     *
     * The stored `base_sha` is only as fresh as the last push job, and merging
     * from it either rebuilt the merge on an old tip or tripped the ref guard
     * below with "the base branch moved" on a branch nobody was pushing to. The
     * stack merge already read the live tip; this is the same rule.
     */
    const liveBase = await runGit(resolved.path!, ['rev-parse', '--verify', `refs/heads/${String(pullRequest.base_branch)}`])
    if (!liveBase.ok)
      return refuse(request, 'The base branch no longer exists', 409)

    const baseSha = liveBase.stdout.trim()

    /*
     * And the head, which has to be what the row says.
     *
     * The stored `head_sha` is only as fresh as the last push job. Merging it
     * while a newer push was still queued landed the older commit, marked the
     * pull request merged, and then deleted the branch that held the newer one
     * - work nobody reviewed, merged, or could find again from the pull
     * request. Refused instead, until the row catches up and somebody looks.
     */
    const liveHead = await runGit(resolved.path!, ['rev-parse', '--verify', `refs/heads/${String(pullRequest.head_branch)}^{commit}`])
    if (!liveHead.ok)
      return refuse(request, 'The head branch no longer exists', 409)

    if (liveHead.stdout.trim() !== String(pullRequest.head_sha))
      return refuse(request, 'The head branch has moved since this pull request was last updated. Look at what is there now, then merge again.', 409)

    const expectedHead = String(request.get('sha') ?? '').trim()
    if (expectedHead && expectedHead !== String(pullRequest.head_sha))
      return refuse(request, 'That is not the head of this pull request any more. Look at what is there now, then merge again.', 409)

    const commits = await subjectsOnBranch(resolved.path!, baseSha, String(pullRequest.head_sha))
    const message = mergeCommitMessage(strategy, {
      number,
      title: String(pullRequest.title),
      body: String(pullRequest.body ?? ''),
      headBranch: String(pullRequest.head_branch),
      baseBranch: String(pullRequest.base_branch),
      commits,
    })

    // The caller's words win over the template's. Somebody editing a squash
    // message at merge time is writing the only commit message that change will
    // ever have, and a template that overrode it would make the field a lie.
    // Absent means use the template; empty means they deleted it, which for a
    // subject is not a commit message anybody can read, so the template stands.
    const givenSubject = String(request.get('subject') ?? '').trim()
    const givenBody = request.get('body_text')

    const merged = await performMerge(resolved.path!, {
      strategy,
      base: String(pullRequest.base_branch),
      headSha: String(pullRequest.head_sha),
      baseSha,
      subject: givenSubject || message.subject,
      body: givenBody === undefined ? message.body : String(givenBody),
      ...await mergeIdentity(strategy, user, Number(pullRequest.author_id)),
    })

    if (!merged.ok)
      return refuse(request, 'The merge failed', 409, { body: { detail: merged.error } })

    await db
      .updateTable('pull_requests')
      .set({
        state: 'merged',
        merge_commit_sha: merged.sha,
        merged_at: new Date().toISOString(),
        merged_by_id: user.id,
      })
      .where('id', '=', Number(pullRequest.id))
      .execute()

    /*
     * And the shadow row, which has no idea what merging is.
     *
     * `issues.state` is an enum of open and closed, so a merge lands there as
     * closed. That is the honest mapping rather than a value the column would
     * refuse: whether it merged is the pull request's business, and the row
     * exists so the number resolves, not to retell the story.
     */
    await syncIssueRow({
      repositoryId: Number(repository.id),
      number,
      state: 'merged',
      closedAt: new Date().toISOString(),
      closedById: Number(user.id),
    })

    // The head branch, if this repository asked for it to go.
    //
    // After the row says merged, never before: a delete that ran first and then
    // failed to record the merge would leave a pull request that still offers
    // to merge a branch which no longer exists. And never when something is
    // stacked on it - a child pull request's own base is this branch until it
    // is retargeted below, and deleting it first is deleting the thing they are
    // proposed against.
    const head = String(pullRequest.head_branch)

    // Every other open pull request built on this branch, which is both the
    // ones stacked on this pull request and any that simply share a head. The
    // rule itself is `mayDeleteHeadBranch`, tested on its own; this only counts.
    const stillOnHead = await db
      .selectFrom('pull_requests')
      .select(db.fn.count('id').as('count'))
      .where('repository_id', '=', repository.id)
      .where('head_branch', '=', head)
      .where('state', '=', 'open')
      .where('id', '!=', Number(pullRequest.id))
      .executeTakeFirst()

    /*
     * And the ones proposed *against* it that the retarget below will not
     * move. Those stacked on this pull request are retargeted; one opened
     * against this branch before this pull request existed has no stack parent,
     * so deleting the branch left it with a base that no longer exists and a
     * merge that answered "base branch no longer exists" forever.
     */
    const basedOnHead: any[] = await db
      .selectFrom('pull_requests')
      .select(['id', 'stack_parent_id'])
      .where('repository_id', '=', repository.id)
      .where('base_branch', '=', head)
      .where('state', '=', 'open')
      .execute()
    const builtOnHead = basedOnHead.filter(row => Number(row.stack_parent_id ?? 0) !== Number(pullRequest.id)).length

    // The head branch's own rules, which say whether it may be deleted at all.
    const headRules = await db.selectFrom('protected_branches').selectAll().where('repository_id', '=', repository.id).execute()
    const headIsProtected = rulesFor(headRules as any[], head).some((rule: any) => !isTrue(rule.allow_deletion))

    let deletedBranch = false
    const mayDelete = head !== '' && mayDeleteHeadBranch({
      deleteOnMerge: Boolean((repository as any).delete_branch_on_merge),
      headIsDefaultBranch: head === String(repository.default_branch) || head === String(pullRequest.base_branch),
      // Cross-repository pull requests are not modelled yet, so a head is
      // always in this repository. Named rather than assumed, so the day forks
      // arrive this reads as a thing to revisit rather than as a silent bug.
      headIsFork: false,
      openPullRequestsOnHead: Number(stillOnHead?.count ?? 0) + builtOnHead,
      headIsProtected,
    })

    if (mayDelete) {
      // Only if it still points at what was merged: a push that landed after
      // the merge is work that has not been merged, and must not go with it.
      const removed = await runGit(resolved.path!, ['update-ref', '-d', `refs/heads/${head}`, String(pullRequest.head_sha)])
      deletedBranch = removed.ok
    }

    // Anything stacked on this one now points at a branch that has landed.
    const children = await db
      .selectFrom('pull_requests')
      .select(['id', 'base_branch', 'stack_parent_id'])
      .where('stack_parent_id', '=', Number(pullRequest.id))
      .where('state', '=', 'open')
      .execute()

    const moves = retargetStack(
      {
        id: Number(pullRequest.id),
        headBranch: String(pullRequest.head_branch),
        baseBranch: String(pullRequest.base_branch),
        stackParentId: pullRequest.stack_parent_id ? Number(pullRequest.stack_parent_id) : null,
      },
      children.map((child: any) => ({
        id: Number(child.id),
        baseBranch: String(child.base_branch),
        stackParentId: child.stack_parent_id ? Number(child.stack_parent_id) : null,
      })),
    )

    for (const move of moves) {
      // A child adopting the merged parent's base also adopts the sha the
      // base now points at. The row's base_sha is what the eventual merge
      // guards its update-ref on; left at the parent's old head, every merge
      // of a retargeted child would be refused as "the base moved" - because
      // it had, at retarget time, and nothing had said so.
      const adoptedBase = move.baseBranch === String(pullRequest.base_branch)

      await db
        .updateTable('pull_requests')
        .set({
          base_branch: move.baseBranch,
          stack_parent_id: move.stackParentId,
          ...(adoptedBase ? { base_sha: merged.sha, mergeable_state: 'unknown' } : {}),
        })
        .where('id', '=', move.id)
        .execute()
    }

    // Retargeting moved the children's bases; restacking moves their
    // branches, so a child of a squashed parent stops showing the parent's
    // work in its own diff. Only the children the retarget itself moved -
    // one somebody pointed elsewhere by hand keeps their branch untouched -
    // and a conflict or a race leaves the branch alone. Each rebased child
    // gets its row brought current and an auto-merge attempt, which is what
    // makes an armed stack land in order: the layer above becomes ready the
    // moment the layer below lands. Never fails the merge that already
    // happened.
    const restacked: Array<{ id: number, outcome: string }> = []
    try {
      const { restackChild } = await import('./restack')
      const { attemptAutoMerge } = await import('./autoMerge')
      const retargeted = new Set(
        moves.filter(move => move.baseBranch === String(pullRequest.base_branch)).map(move => move.id),
      )

      for (const child of children) {
        if (!retargeted.has(Number(child.id)))
          continue

        const row = await db
          .selectFrom('pull_requests')
          .select(['id', 'head_branch', 'head_sha'])
          .where('id', '=', Number(child.id))
          .executeTakeFirst()

        if (!row)
          continue

        const outcome = await restackChild({
          diskPath: resolved.path!,
          child: { id: Number(row.id), headBranch: String(row.head_branch), headSha: String(row.head_sha) },
          parentOldHead: String(pullRequest.head_sha),
          baseBranch: String(pullRequest.base_branch),
        })

        restacked.push({ id: outcome.pullRequestId, outcome: outcome.outcome })

        if (outcome.outcome === 'rebased' && outcome.newHead) {
          await db
            .updateTable('pull_requests')
            .set({ head_sha: outcome.newHead, mergeable_state: 'unknown' })
            .where('id', '=', Number(row.id))
            .execute()

          await attemptAutoMerge(Number(row.id))
        }
      }
    }
    catch {
      // The merge landed; a child left unrestacked is the pre-restack world,
      // which every stack survived until now.
    }

    // Issues the description says this closes. Done after the merge landed,
    // never before: closing an issue for a merge that then failed leaves
    // somebody's report shut with nothing to show for it.
    const closed = await closeReferenced(
      String(pullRequest.body ?? ''),
      { owner: String(request.get('owner')), repository: String(repository.name) },
      Number(repository.id),
      number,
      Number(user.id),
    )

    // Last, after the branch moved, the row says merged, the stack retargeted
    // and the issues closed. Announcing a merge that then failed to record is
    // the one notification nobody can take back.
    const { notify } = await import('../../Notifications/emit')
    await notify('pr:merged', {
      actorId: user.id,
      actorHandle: user.handle,
      repositoryId: repository.id,
      owner: String(request.get('owner') ?? '').trim().toLowerCase(),
      repository: repository.name,
      subjectType: 'pull_request',
      subjectId: Number(pullRequest.id),
      number,
      title: String(pullRequest.title ?? ''),
      // Merging somebody else's pull request does not sign you up for the rest
      // of its conversation - there rarely is one after a merge.
      subscribeActor: false,
    })

    return response.json({
      number,
      state: 'merged',
      strategy,
      merge_commit_sha: merged.sha,
      retargeted: moves.map(move => move.id),
      restacked,
      deleted_branch: deletedBranch,
      closed,
    })
  },
})

/** Commit subjects on the head that are not on the base, oldest first. */
async function subjectsOnBranch(path: string, baseSha: string, headSha: string): Promise<string[]> {
  const result = await runGit(path, ['log', '--reverse', '--format=%s', `${baseSha}..${headSha}`])

  return result.ok ? result.stdout.split('\n').filter(Boolean) : []
}

/**
 * Close the issues a merged pull request said it would.
 *
 * Only issues that are open, and only issues: the numbering is shared with
 * pull requests, so `fixes #12` where 12 is a pull request would otherwise
 * close it as though it were a report.
 *
 * Failures here are not merge failures. The branch has already landed, and
 * answering the merge with an error because a follow-up write failed tells the
 * caller the wrong thing about the thing they asked for.
 */
async function closeReferenced(
  body: string,
  scope: { owner: string, repository: string },
  repositoryId: number,
  selfNumber: number,
  actorId: number,
): Promise<number[]> {
  const targets = withoutSelf(closingTargets(body, scope), selfNumber)
  if (targets.length === 0)
    return []

  try {
    const open = await db
      .selectFrom('issues')
      .select(['id', 'number'])
      .where('repository_id', '=', repositoryId)
      .where('number', 'in', targets.map(target => target.number))
      .where('is_pull_request', '=', false)
      .where('state', '=', 'open')
      .execute()

    if (open.length === 0)
      return []

    // Through `updateWhereIn` for the chunking: a pull request can close as
    // many issues as its description names, and no call site should have to
    // remember a driver's parameter ceiling. See `app/Actions/Support/rows.ts`.
    await updateWhereIn('issues', 'id', open.map(row => Number(row.id)), {
      state: 'closed',
      state_reason: 'completed',
      closed_at: new Date().toISOString(),
      closed_by_id: actorId,
    })

    await recountOpenIssues(repositoryId)

    return open.map(row => Number(row.number))
  }
  catch {
    return []
  }
}
