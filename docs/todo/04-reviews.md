# 04 - Reviews

The reason this project exists. Everything before it is scaffolding for this phase.

The standard to hold: reviewing a hundred-file diff should stay fast and legible, a review thread
should survive a force-push, and a large change should be reviewable as a stack of small ones.
Matching GitHub is the floor, not the goal.

## Models

- [x] `app/Models/PullRequest.ts`: `repository_id`, `number` (shares the issue sequence),
      `title`, `body`, `author_id`, `state` (open, closed, merged), `head_repository_id`,
      `head_branch`, `head_sha`, `base_branch`, `base_sha`, `merge_commit_sha`, `merged_at`,
      `merged_by_id`, `draft`, `mergeable_state`, `stack_parent_id`, `additions`, `deletions`,
      `changed_files`
- [x] `app/Models/PullRequestReview.ts`: `pull_request_id`, `reviewer_id`, `state` (pending,
      approved, changes_requested, commented, dismissed), `body`, `commit_sha`, `submitted_at`.
      The `commit_sha` is what makes a review dismissible when new commits land.
- [x] `app/Models/ReviewThread.ts`: `pull_request_id`, `path`, `line`, `start_line`, `side`
      (left, right), `original_line`, `original_commit_sha`, `resolved`, `resolved_by_id`,
      `outdated`
- [x] `app/Models/ReviewComment.ts`: `review_thread_id`, `review_id`, `author_id`, `body`
- [x] `app/Models/PullRequestReviewer.ts`: requested reviewers, users and teams, with the request
      time and who requested
- [x] Seeders that produce a realistic pull request: several commits, a few threads, one outdated

## Diffs

The engine everything else here depends on. Get it right before building UI on top.

The rendering half of it now has its own phase: [14 - The diff engine](./14-diff-engine.md) covers
streaming, virtualization, worker highlighting, and the benchmark harness, written against
DiffsHub as the standard to beat. What stays here is the git-side correctness: what the diff *is*,
not how fast it draws. Two boxes below (the large-diff strategy and word-level highlighting) are
owned by that phase and are duplicated here on purpose, because a reader of this phase needs to know
they are somebody's problem.

- [x] Compute diffs with `git diff` against the merge base, not the base tip. A diff against the tip
      shows changes the author did not make, which is the single most common way review UIs mislead.
      Both paths do it: `load.ts` resolves the merge base explicitly, and `streamMergeBaseDiff` uses
      the three-dot form, which is the same thing in one command. There is a test holding the
      streamed one to it, against a history where the two answers genuinely differ.
- [x] Parse unified diff output into structured hunks: file, old and new ranges, line origins
- [x] Rename and copy detection
- [x] Binary files, mode changes, symlinks, and submodule bumps each render as themselves rather
      than as noise
- [x] Large-diff strategy: collapse by default past a threshold, load file diffs on demand, and
      never send the whole thing to the browser at once
- [x] Word-level highlighting inside changed lines
- [x] Whitespace-only changes hidden behind a toggle
- [x] Generated files (lockfiles, `.gitattributes` `linguist-generated`) collapsed by default
- [x] Tests against real-world shapes: a moved file, a 5,000 line diff, a file with no trailing
      newline, mixed line endings. All four in `tests/unit/diff-shapes.test.ts`, alongside a quoted
      path, a path containing a newline, and a path containing a quote. The same box is ticked in
      [phase 14](./14-diff-engine.md) and satisfied by the same file.

## Comment anchoring

The part that is genuinely hard, and the part reviewers notice when it is wrong.

- [x] A thread anchors to a path, a line, a side, and the commit it was written against
- [x] When new commits arrive, re-anchor threads by tracking the line through the intervening
      diffs. When the line is gone, mark the thread outdated and keep it readable rather than
      dropping it.
- [x] A thread on a line that a later commit restores becomes current again
- [x] Threads survive a force-push, which is the common case for a rebased branch
- [x] Tests: rebase, amend, force-push, file rename, and the line moving within a file.
      `tests/e2e/thread-anchoring.test.ts` puts a thread on a line and then rebases and force-pushes
      for real; rename and line-movement are unit tests on `reanchor`.

  **Writing it found that every review comment on an added line was marked outdated the moment it
  was left.** Anchoring called `reanchor`, which maps a line *from the old side of a diff to the new
  side* - the right operation for tracking a thread from the commit it was written against to the
  current head, and the wrong one for the diff on screen, where a thread's line is already a
  position. A right-side line is a line of the head; mapping it as an old-side line lands on
  whatever occupies that number in the base, and for an added line there is nothing there at all.

  Commenting on the code being proposed is the most ordinary thing a reviewer does. Every one of
  those comments rendered as a relic of a version that never existed, and no test caught it because
  every existing anchoring test used a context line or the left side. `placeThread` is the correct
  operation and `reanchor` is left alone, because it is right about what it does.

- [x] Track a thread through the diff from the head it was written against to the current head, so a
      rebase that shifts a line carries the comment with it. `reanchor` was always the right
      operation and had never been handed the diff its own doc comment asks for; `loadReviewThreads`
      now resolves it.

  **Two dots, not three.** Three would silently do nothing after a rebase: the merge base of the old
  head and the new one moves with the rebase, so the intervening change vanishes from the answer and
  every thread reports itself unmoved. That is the same one-character mistake as the base-to-head
  diff, with the opposite sign, which is why `streamCommitRangeDiff` says so where it is defined.

  Grouped by `original_commit_sha`, so a pull request with forty threads from three rounds of review
  costs three `git diff` calls rather than forty, resolved once before the stream opens rather than
  per file. Threads already on the current head cost none, which is most of them.

  A sha that has been garbage collected after a force-push cannot be diffed, and that is not fatal:
  the thread stays where it was stored. A review that vanishes because git could not answer a
  question about it is worse than one that is a line out.

## Reviews

- [x] `app/Actions/Pull/OpenPullRequestAction.ts` - from a compare view or after a push, including
      across forks
- [x] Closing, reopening, and moving between draft and ready for review, as one
      `UpdatePullRequestStateAction` over a pure rules module (`state.ts`). Merged is terminal, a
      repeated transition changes nothing so a retry cannot rewrite who closed it, and a reopen
      whose head branch was deleted is refused rather than left with no diff.
- [x] `UpdatePullRequestAction.ts` for the title, body, and retargeting the base branch. Retargeting
      recomputes `base_sha` and re-derives `stack_parent_id`, because the base decides the merge
      base, which decides the diff every review thread is anchored against.
- [x] `RequestReviewAction.ts` for users and teams. Re-requesting after someone has replied is the
      useful case rather than an error, which is why the request row survives a submitted review:
      it clears `responded_at` instead of losing the record of the first ask.
- [x] `StartReviewAction.ts`, `AddReviewCommentAction.ts`, `SubmitReviewAction.ts` - comments are
      pending and private until the review is submitted, so a reviewer can work through a diff
      without sending a dozen notifications
- [x] `ResolveThreadAction.ts`, `UnresolveThreadAction.ts`
- [x] `DismissReviewAction.ts` with a required reason. The review is kept with its state changed
      rather than deleted, so the thread still reads in order, and the request it answered is
      reopened because a dismissal is a way of asking for another look.
- [x] Suggested changes: a suggestion block in a comment that the author can commit in one click
- [x] Per-file viewed state that persists across visits, and across machines. `ReviewedFile` is one
      row per reviewer per file per pull request, read once on load and written as boxes are ticked;
      ticking one folds the file away on the way back too, which is the half that makes it worth
      remembering. Local storage stays in front of it, so a signed-out reader keeps their place and a
      failed request costs nothing. See [phase 14](./14-diff-engine.md#the-file-tree).
- [x] Review a single file at a time: a mode that shows one file and moves to the next, rather than
      one long scroll with the read ones folded

  `?tab=files&file=<path>`: a URL, so the reader's place survives a reload and can be sent to
  somebody. git restricts the render - the whole parse still runs, because totals and thread
  counts describe the pull request and not the screen, but the expensive half (highlighting and
  rendering) is paid for one file. A mode bar says where the reader stands - file N of M - with
  previous, next, and the way out. The URLs are built in the server script, never the template:
  an interpolation that throws (and a helper the template scope does not carry, like
  `encodeURIComponent`, throws) swallows its whole block into an HTML comment - a lesson this
  build re-learned and the flat-flags comment in the view records.
- [x] `CODEOWNERS` parsing, and automatic review requests from it. Read from the **base**, not the
      head: a pull request that adds itself to `CODEOWNERS` would otherwise choose its own reviewers,
      which is a way to be approved by nobody.

  GitHub's rules exactly, rather than improved on. A `CODEOWNERS` file is almost always copied in
  from somewhere else, so reading it differently is not a design choice - it is assigning the wrong
  people quietly. The three that a homegrown matcher gets wrong: **the last matching rule wins**, not
  the first and not all of them; a pattern with no slash matches at **any depth**, so `*.ts` is not
  top-level only; and `*` does not cross a slash while `**` does, which is why GitHub documents
  `/docs/*` as covering a directory's files and not its subdirectories.

  Writing the end-to-end fixture, I put the catch-all `*.md` at the bottom and it took `docs/guide.md`
  away from the docs owner - the exact mistake the unit tests warn about, made while writing the test
  for it. That is the argument for reading the rule exactly rather than the way it feels like it
  should work, and the fixture now says so where it orders the lines.

  The author is never asked to review their own change, which is most of what this does in practice:
  being named as the owner of a file you are changing is the normal case. A name matching nobody here
  - a team, an email address, somebody who has left - is skipped rather than failing the request,
  because refusing to open a pull request over a stale line in a checked-in text file would make an
  unrelated problem look like the forge being broken.

- [x] Resolve a team (`@org/team`) to its members. Teams parse and are carried through as owners
      rather than dropped, so the file is read faithfully; turning one into people is phase 1's
      model.

  `resolveOwners` in `codeowners.ts`: the organization by handle, the team by slug within it, the
  members through `team_members`. Resolved in file order so a team's members arrive where the team
  was written, and deduplicated by user - somebody named directly and through a team is one person
  asked once. A team the forge has never heard of resolves to nobody, exactly like an unknown
  handle. The author is excluded even when the naming is indirect: being on the team does not put a
  request for your own change in your own queue, and the e2e's team deliberately includes the
  author to hold that.

## Merging

- [x] Mergeability computed with `git merge-tree --write-tree`, which merges in memory and cannot
      move a ref. There is a test holding it to that, because the alternative implementations
      (a temporary worktree, a real merge on a scratch branch) all can.
- [x] Cached against the two commits it was computed from, which is what makes "invalidated on
      push" fall out for free: the moment either side moves, the stored answer no longer matches.
      No hook has to remember to clear anything. An unknown answer is deliberately not cached, so a
      transient git failure retries instead of sticking.
- [x] Conflicts reported with the conflicting files named, not just a boolean. git already says
      which they are, so withholding them sends somebody to their terminal to rediscover what we
      know.
- [x] Computed in the background rather than on page load. It is computed in the view for now; the
      cache makes that one merge per pair of commits rather than one per visit, but it still means
      the first visitor after a push waits for it. This needs the queue (phase 5 prerequisites).

  It needed less queue than it thought: the push is the moment the cached answer goes stale, and
  the push already runs `ProcessPushJob`. The job's cheap half marked the state unknown; it now
  also recomputes, after the head shas are brought current, so the answer lands keyed to the new
  head and the page's own call finds the cache warm. Nothing about the view changed - a job
  failure costs only the head start, and the view recomputes on demand exactly as before.
  `tests/e2e/background-mergeability.test.ts` pushes, runs the job, and asserts the row already
  holds `clean` keyed to the new head.
- [x] Merge strategies: merge commit, squash, rebase. Each configurable per repository, with a
      default. Three boolean columns rather than a parsed list, because a list can be malformed and
      a malformed merge setting is a branch rule that quietly stops applying - `required_checks` on
      `protected_branches` needs a whole paragraph in the merge action about what a corrupt value
      means, and a column per strategy needs none.

  A row written before the columns existed reads as allowing everything. Reading a null as "not
  allowed" would have stopped every merge in every repository on the day the migration ran, which is
  the worst possible moment for a new setting to be strict.

  The default is deliberately *not* narrowed to what is allowed. A default that is not allowed is a
  misconfiguration, and quietly substituting a different strategy is how somebody squashes a branch
  they meant to rebase; it is refused with a sentence instead.

- [x] `MergePullRequestAction.ts` enforcing protected branch rules: required approvals, required
      checks, no changes requested outstanding, conversation resolution. Every reason is collected
      and returned together rather than the first one found - a contributor who fixes the conflict
      only to be told they also need an approval has been sent round the loop twice for no reason.
- [x] Commit message templates for squash and merge, editable at merge time. The caller's words win
      over the template: somebody editing a squash message is writing the only commit message that
      change will ever have, and a template that overrode it would make the field a lie.
- [x] Auto-merge: merge as soon as requirements are met. Needs the queue, because "as soon as" means
      something has to notice a check reporting or an approval landing (phase 5 prerequisites).

  "As soon as" turned out to mean "at the next event that could have satisfied the requirements",
  which is exactly when the requirements change - so there is nothing to poll and no queue to wait
  for. Arming stores the strategy and who asked on the pull request, and `attemptAutoMerge` runs as
  a tail on every such event: a review landing, a thread resolving, a push arriving (head or base),
  mergeability refreshing. When the checks API lands (phase 9), its report action calls the same
  function.

  The attempt *is* `MergePullRequestAction`, invoked as the arming user with a synthesized request:
  that action owns every rule, and a second path through merging would be a second place for one to
  quietly stop being right. A refused attempt is an ordinary outcome and the arm stays armed; two
  events attempting at once both end in the guarded `update-ref`, so exactly one lands. Arming with
  a strategy the repository disallows is refused at arm time - an arm that can never fire is a
  promise the product knows it will break. Arming a pull request whose requirements are already met
  merges it now.

  Building it found a real one: `findRepositoryByPath` never selected the merge-settings columns,
  so `allowedStrategies`, `defaultStrategy` and `delete_branch_on_merge` all read `undefined` in
  the merge action - permissive by the written-before-the-columns rule - and the per-repository
  strategy restrictions and delete-on-merge were configurable and silently inert. The columns ride
  the row now, and the auto-merge e2e holds the refusal.
- [x] Delete the head branch on merge, optionally. Off by default, because deleting somebody's
      branch is not recoverable through the interface and a repository that starts doing it because
      a default changed is one that lost work nobody asked it to lose. Refused while any other open
      pull request is built on that branch, which would otherwise break theirs and take the branch
      they are still working from.
- [x] Offer to restore a deleted head branch. The sha is on the merged pull request, so this is a
      button and a ref write; what it needs is somewhere to put the button.

  The button lives in a "Head branch" panel in the conversation page's sidebar, offered on merged
  pull requests whose branch is gone, to readers with `repository:push` - the ability the endpoint
  checks, because creating a branch is a push whatever button did it. The write is a *guarded*
  create (`update-ref` with the all-zeroes old value, git's spelling of "must not exist"): between
  the check and the write somebody may push a new branch under the old name, and overwriting theirs
  with an old sha would be losing their work to a button. A commit pruned since the merge is
  reported as what it is. `tests/e2e/restore-branch.test.ts` asks the route with real credentials
  and asks git where the ref ended up - including that a refused restore wrote nothing.
- [x] Tests: every strategy, every protection rule, and a race where two pull requests merge at once.
      The strategies and the rules are covered in `tests/unit/merge.test.ts` and
      `tests/unit/merge-apply.test.ts`; the race is not, and it is the one that needs two processes.

  The race is in `merge-apply.test.ts` now, and it genuinely is two processes: `performMerge`
  shells out, so the contenders are git processes serialized by the ref lock on disk, not by
  anything in the test's runtime. Two merges race from the same observed base - a squash against a
  rebase, so both strategies' paths to `update-ref` are in it - and what is held is not who wins,
  because either may, but that exactly one does, that the ref is exactly where the winner put it,
  and that the loser was refused for the stated reason with nothing written.

  Those tests then caught a break they were not written for. `git replay` printed its ref update and
  applied nothing until git 2.54, which made applying the default and printing opt-in behind
  `--ref-action=print`. Under the new default the guard is simply gone: replay moves the branch
  itself, unconditionally, so a push that arrived mid-merge is overwritten rather than refused. It
  also prints nothing, so the code found no sha and answered "the replay produced no commit" - a
  rebase merge that reported failure and landed anyway. `performRebase` now passes the flag, and
  falls back only when git says it does not know it, because falling back on a conflict would trade
  a refusal for an unguarded ref update.

## Stacked pull requests

The differentiator. Nothing else in this space handles it well.

Most of this was built and left unticked, which is the failure this file opens by warning about. The
boxes below were audited against the code and against a new end-to-end test rather than ticked from
memory.

- [x] `stack_parent_id` makes a pull request depend on another, and it is filled in *automatically*:
      a pull request opened against another open pull request's branch is part of a stack, and
      `OpenPullRequestAction` says so. Nobody declares it.
- [x] A stacked pull request diffs against its parent's head, so it shows only its own changes.

  This falls out of the base being the parent's branch rather than from anything that states it, so
  nothing in the code asserted it and it could have stopped being true silently.
  `tests/e2e/stacked-diff.test.ts` builds a real three-deep stack, opens all three through the real
  action, and checks the middle one carries one file. It also checks what the same head diffed
  against the *default* branch would carry - all three - which is what makes the first assertion
  measure something rather than pass by coincidence.

  It matters more than it sounds: a middle pull request that showed its parent's changes would make
  the reviewer read the same code twice, and a stack would be worse than one large branch rather
  than better.
- [x] The interface shows the whole stack, with each entry's position and state (`StackNav.stx`,
      `positionIn`, `stackSummary`).
- [x] Merging a parent automatically retargets its children to the parent's base. A child somebody
      has already pointed elsewhere keeps its base and only loses the stack link, so retargeting
      never moves a branch out from under a decision somebody made by hand.
- [x] Merge the whole stack in order in one action, stopping cleanly if one fails. Landing is
      contiguous from the bottom by definition - merging the third without the second would take the
      second's commits with it - so `MergeStackAction` lands the longest ready run and reports how
      far it got. A partial land is a correct outcome, not a failure.
- [x] Detect a stack from branch topology *on push*, before a pull request exists, and offer it.
      Detection at open time is done and is most of the value; this is the half that would let
      somebody push three branches and be offered the stack rather than opening three pull requests
      in the right order.

  The offer arrives where the pusher is guaranteed to be looking: the post-receive hook now prints
  whatever `messages` the report endpoint answers, and git relays them as `remote:` lines. The
  endpoint notices synchronously - a few ancestor checks against open pull request heads and the
  push's own sibling branches, nearest tip winning so a grandparent is not named as a parent - and
  a branch that already has a pull request is left alone, because it has already chosen. An offer,
  never an action: opening pull requests uninvited would cross the suggestion-versus-request line
  with a whole workflow. The offered link is the compare page's address, which is the next item's
  job to answer.
- [x] Tests: a three-deep stack, merging out of order, and a parent closed without merging. All
      three in `tests/unit/stack.test.ts` - "the top being ready does not let it jump the queue" is
      the out-of-order case, and "a closed parent orphans its child" is the third.

## Reviewing at scale

Everything above makes one review possible. This section is about the reviewer who has eleven of
them waiting and forty minutes, which is the actual condition of the job and the thing no forge
treats as a first-class problem. If ReviewOS is going to claim the review is the primary object,
this is where the claim is either true or marketing.

- [x] **Since I last looked.** A per-reviewer incremental diff: what changed between the commit you
      last reviewed and the head, not a commit range you have to assemble yourself.

  Answered as a *list of files*, not a diff. The reviewer already has the diff on screen; what they
  are missing is which of its three hundred files their earlier conclusion no longer covers. So the
  endpoint returns paths and the screen filters what is already there, which also means no second
  copy of the patch crosses the wire.

  It narrowed only the *sidebar* until the viewer learned to hold a subset - the list said "3 of 43"
  while the diff beside it still showed all 43, so the reader scrolled past forty unchanged files to
  reach the three that moved. Both halves narrow together now, and nothing is re-fetched in either
  direction: a file that survives the filter keeps its element, its measured height and the rows
  already downloaded for it, and the reader's place follows the file they were reading rather than
  the position it used to occupy. Written up in [phase 14](./14-diff-engine.md#virtualization-the-list-is-the-product).

  `git diff lastSeen head` is the obvious implementation and it is wrong twice over. Two tips
  compared directly carry every commit that landed on the base in between, so a reviewer who looked
  on Monday is shown a hundred files somebody else changed on Tuesday; and after a force-push the two
  tips share no history at all, so the answer is the whole branch. That is where GitHub gives up.

  What is compared instead is each head against **its own merge base** - the three-dot diff the pull
  request is already rendered from - and then the two patches, file by file. The same patch for a
  path means the proposal for that file has not moved, whatever happened underneath it. This is
  rebase-proof by construction rather than by special-casing: a rebase moves both merge bases, and a
  file the rebase did not touch produces the same patch byte for byte and drops out. A file the
  rebase *did* touch is named, which is correct - the change now applies to different surrounding
  code, and whether it still makes sense is a question only the reviewer can answer.

  A digest per path is held, never a patch, so this keeps the rule the rest of the diff engine is
  built on. `tests/e2e/since-last-look.test.ts` builds a repository, moves the base under the branch,
  rebases, force-pushes, and asserts the unmoved file is *not* put back in front of the reader -
  which is the only assertion in it that a naive implementation would fail.

- [x] Advance "last looked" explicitly, so a reviewer can say they have caught up without submitting
      a verdict. It is currently the later of their last review and their last viewed-file mark,
      which is right for the common case and has no way to say "I have read this round".

  A third record: `ReviewCheckpoint`, one row per reviewer per pull request, upserted in place -
  the history of catch-ups is not worth keeping, because the only question is "where did this
  reader get to" and only the latest answer is the answer. `lastSeenHead` takes the latest of all
  three, so a review submitted after a checkpoint outranks it. The button is in the conversation
  page's Conversations panel, for signed-in readers who may review, and the endpoint records the
  head *as it is then* rather than one the client names - a stale page must not mark a round read
  that its reader never saw offered.

  The e2e caught the bug worth writing down: the upsert's first draft stamped rows with
  `CURRENT_TIMESTAMP`, which writes the database server's *local* clock into these naive timestamp
  columns while the application writes UTC ISO strings everywhere - so a checkpoint outranked
  reviews submitted up to eight hours after it, for as many hours as the server sits east of
  Greenwich. The time is bound as a parameter now, and worth checking for anywhere else raw SQL
  writes a clock.
- [x] A line-level interdiff for a file that did change, rather than sending the reader back to its
      whole diff. `git range-diff` is the shape of the answer; rendering a diff of diffs in a viewer
      built for file diffs is the open question.

  `git range-diff` turned out to be the shape of a different answer: it pairs *commits*, calls one
  `=` unchanged even when its hunks moved - contradicting `patchSignature`'s rule that hunk
  movement is a thing to re-read - and answers per commit, not per file. What is diffed instead is
  the two three-dot patch texts themselves, normalized exactly as the fingerprints normalize
  (`index ` lines dropped, one shared rule), compared with `git diff --no-index` - whose exit 1
  means "different", the answer, not an error - and rendered by the row renderer every diff
  already uses: outer +/- for what the round changed, the inner patch's markers riding as content,
  no tokens (highlighting patch text as the file's language would be wrong) and no anchors (these
  numbers are positions in a patch, and a link would point at the wrong line). It surfaces on the
  streamed screen as a per-file "what changed since you looked" on exactly the files the
  since-last-look answer named, inserted beside the file's table - never inside it, because the
  row numbering the windows live on must not move. The e2e amends and force-pushes so every sha
  differs, and holds the assertion a naive implementation fails: the file whose proposal did not
  move answers "unchanged" instead of repeating itself.
- [x] **Separate the mechanical from the meaningful.** Each hunk is classified as formatting only, a
      symbol renamed throughout, a block that moved unchanged, or logic. A file whose every hunk is
      mechanical *for the same reason* arrives folded with that reason on its header and in the
      sidebar, and the sidebar counts them: `5 files, 1 viewed, 2 mechanical`.

  **Said out loud** is the whole safety argument, not a nicety. A reviewer told "two mechanical" can
  open them and disagree; a reviewer silently shown less has been lied to about the size of what they
  approved. Nothing is ever removed from the diff.

  Every rule is conservative in the same direction, and the tests are mostly about what the
  classifier *refuses* to call mechanical, because a false "this is just a rename" hides a real change
  inside a diff somebody has been told is safe to skim. So: a substitution has to be identifier
  shaped on both sides, which is what stops `const limit = 1` becoming `2` reading as a rename; the
  same swap has to hold on *every* changed line, so eighty-nine renames and one real edit is logic; a
  moved run has to be at least three lines, or every closing brace in every language is a move; and a
  file that is mechanical two different ways gets no single reason, because the honest summary of it
  is the diff.

  A file that is only *partly* mechanical stays open and claims nothing. Folding it would hide the
  one line anybody needed to read behind a badge saying it was safe to skip.

  A file that is *half* formatting and half logic gets no badge of its own, so each mechanical hunk
  is labelled on its own separator instead - the row a reader's eye already stops at on the way into
  a hunk. Only there: a file already badged "formatting only" would repeat itself on every separator
  inside it, and noise is how a reader learns to stop reading badges.

- [x] *Fold* the mechanical hunks, rather than only labelling them. Folding changes how many rows a
      file renders as, and that number is the same in three places by design - what `countRows`
      counts, what `renderDiffRows` emits, and what the client asks for by index. A fold is a change
      to all three at once plus a re-measure when the reader opens one, which is why the label
      shipped first.

  Both screens, two mechanisms, one arithmetic. The policy is `foldedHunkIndexes`: mechanical
  hunks of mixed files only - single-reason files fold whole and already did - and a hunk carrying
  a review thread never folds, because a hidden conversation is a conversation lost. On the
  no-script page each folded hunk is a closed `<details>` whose summary says the reason and the
  count (never inside a table, where browsers silently foster-parent it out - so folded files
  render as per-hunk segments). On the streamed screen the fold is numeric: the manifest's `rows`
  are the *effective* counts, `folds` carries what each hidden hunk would add back, and unfolding
  adds rows, drops the file's cached markup and windows, and refetches with the opened hunks named
  - the rows endpoint applies the same default set minus `open`, threads included, so the counts
  and the markup are one computation (`defaultFoldsFor`) in every consumer.
  `tests/unit/hunk-folds.test.ts` holds the three-way agreement, the thread exclusion, and that a
  file with nothing to fold renders exactly as before.
- [x] A block that moved between two *files* reads as a delete and an add. Detecting that needs the
      whole diff in view rather than one file, which the streaming manifest deliberately does not
      have.

  `crossmoves.ts`: the same run reduction `movedRuns` already does, accumulated across files
  instead of within one - `changedRuns` is the shared walk, so the two detectors cannot disagree
  about what a block is. Stricter than the within-file rule on purpose (five lines, exact trimmed
  equality, exactly one departure and one arrival in different files), because the matching space
  is the whole diff and every language's brace runs collide; anything cloned, duplicated, or
  edited by one line claims nothing, and the refusal cases are most of the test file. Each end
  gets a sentence on its hunk separator - `moved to b.ts`, `moved from a.ts` - on the
  conversation page, which is the one place the whole diff is in hand. The streamed screen does
  not run the whole-diff pass yet: its manifest never holds the whole patch, and a streaming
  ledger of run digests is the shape of that extension when it is wanted.
- [x] Commit-by-commit review for branches whose history was written to be read, rather than forcing
      every change through one squashed view

  `?tab=files&commit=<sha>`: one commit's own diff against its first parent, with previous and
  next through the branch oldest-first, entered from "review this step" on the commits tab.
  Membership on the branch is the safety gate, not just sha syntax - without it the page would
  render any reachable commit's diff under a pull request's framing. Threads are deliberately
  absent and the page says so: a thread's line and side are positions in the base...head diff,
  and painting them into an intermediate step would put comments on code they are not about -
  the reanchor lesson, avoided by not asking.
- [x] **The review queue is the home screen.** `/reviews`: what is waiting on you and what you are
      waiting on, ordered by how long it has been waiting and how blocked the author is. First in the
      navigation, because it is the question somebody opens a forge to answer.

  Rendered entirely on the server with no client script. A queue is a list of links; it does not need
  a runtime, and a page that reads its own state on every load can never show a stale count.

  The ordering is the feature, so it is a pure function over values and it is written down. Age,
  weighted three ways and no more, because every extra term is another thing a reader cannot hold in
  their head when the order surprises them: a **draft sorts below everything** whatever its age,
  since somebody who has not marked their work ready has not asked; **being the only reviewer counts
  double**, because nobody else can unblock it; and **an approval already in halves it**, because the
  pull request can move without you.

  Every row says why it is where it is - `2d, only you`, `5h, 3 asked` - because a queue that cannot
  explain its own order is one people route around and go back to reading email. Ties break on the
  pull request's own number, so two reloads a second apart produce the same list.

  The two halves are two queries rather than one clever union: "who was asked and has not answered"
  and "whose pull requests have an unanswered request" are genuinely different questions, and one
  statement for both is how one of them silently stops being right. `tests/e2e/review-queue.test.ts`
  covers the rule most likely to be got wrong - the reviewer row is *kept* when a review lands, so a
  read that forgets `responded_at IS NULL` shows a queue that never empties.

- [x] A count on the navigation item, so the answer is visible without opening the page.

  The query is cheap - one indexed `COUNT` - and the decision it needs is not about staleness, it is
  about where it runs. The badge belongs in `layouts/app.stx`, which has no `<script server>` and is
  used by every page in the product; an stx server script that throws renders its page with every
  variable undefined and says nothing, so putting the first one into the shared layout means one
  mistake blanks the whole application rather than one screen. Worth doing, worth doing deliberately,
  and worth a guard that cannot throw.

  The answer to "where it runs" is: not in the layout at all. `ReviewQueueBadge.stx` is a component,
  so the layout carries one tag and no script, and everything the component does sits inside a guard
  that cannot throw - any failure renders no badge, which is what a signed-out reader gets on
  purpose. The count is `outstandingRequestCount` in `queue.ts`, beside the queries it must agree
  with and reading `responded_at IS NULL` the same way; it counts the waiting-on-you half only, and
  excludes drafts, deliberately diverging from the list - the queue can say "not asking yet" beside
  a draft, and a badge has no room for the sentence. Zero renders nothing rather than a `0`: a zero
  on the navigation is the forge saying "nothing needs you" every second of the day, and silence
  says it better. `tests/e2e/review-queue-badge.test.ts` asks the rendered page, not the function,
  for each kind of reader.
- [x] Suggested reviewers from who actually changed these lines, weighted by recency, not only from
      `CODEOWNERS`. Include current review load, so the suggestion does not always name the same
      person.

  `CODEOWNERS` answers "who is responsible", which is a policy; this answers "who knows this code",
  which is a fact, and the two disagree often enough to both be worth having. The owner of a
  directory is frequently not the person who wrote the twelve lines somebody just changed.

  Three terms. **Who touched these paths**, from `git log` over the changed paths only - reading the
  repository at large would name the most prolific committer for every pull request, which is a
  suggestion nobody reads twice. **How recently**, halving every ninety days: a curve rather than a
  cliff, because there is no honest date on which somebody stops knowing a file. And **how much is
  already waiting on them**, reciprocally, so it can never reach zero - somebody buried in requests
  is still the right answer when they are the only person who has touched the file. Being busy is a
  reason to prefer somebody else, not a reason to be invisible.

  A suggestion, never a request. `CODEOWNERS` requests automatically because a file in the repository
  said to; this is the forge having an opinion, and an opinion is offered. Requesting from a
  heuristic would fill every queue with guesses, and a queue full of guesses is one people stop
  reading. Every suggestion says why - `3 commits here, last 5d ago, 2 waiting on them` - because a
  name nobody can account for is one people either click without thinking or ignore.

  History is read on the **base**. The head's recent commits are the ones being reviewed, and
  counting them would suggest the author of the change as the reviewer of it.

- [x] Show the suggestions somewhere. The endpoint exists and nothing calls it, which is a feature
      with no interface. It is an endpoint rather than something the conversation page computes
      inline on purpose: it costs a `git log` over the changed paths, and paying that on every render
      of every pull request page to fill a panel most readers will not use is the wrong default.
      Fetched when the reviewer list is opened is the shape it wants.

  A `<details>` panel in the conversation page's sidebar (`SuggestedReviewers.stx`), above the
  Reviews panel: who should look, above who has looked. The `<details>` opens and closes with no
  script; the one script it carries notices the first open - and only the first - and fetches, so
  the `git log` is spent when a reader asks and never at render. Each name carries its reason
  verbatim, and nothing submits anything: a suggestion, never a request, exactly as the item above
  says. Offered to signed-in readers with `pull:review` on open pull requests - an anonymous reader
  cannot ask anybody, and a suggestion on a merged pull request is dead weight. The endpoint answers
  anonymous readers of public repositories more loosely than that gate implies, which is worth a
  look of its own someday.

  `tests/e2e/suggested-reviewers-panel.test.ts` pins the surface the in-process test cannot: the
  endpoint answering a fetch whose only credential is a cookie, and the rendered page carrying the
  panel and its URL but none of the answer - the cost deferred, asserted in markup. Getting it to
  pass surfaced that a page rendered through `route.serve()`'s file routing has no
  `__stxServeContext`, only raw headers, so every view read its readers as strangers there:
  `cookieJarFromHeader` is the shared parse, this page asks whichever pipeline answered, and the
  same fallback is owed to every other view that reads `serveContext?.cookies`.

  And one to know before writing the next client script: stx's client bridge seeds any identifier a
  client script shares with the server scope into the page as a `var`. This page's server scope has
  a `headers` binding holding the request headers, so the panel's first draft - an innocent
  `fetch(url, { headers: { Accept: ... } })` - serialized the reader's session cookie into the HTML.
  The word `headers` in a *client* script is enough. The test now asserts the token is not in the
  page, whatever the next mechanism would be.

- [x] A settings screen for the merge strategies. The columns exist and `MergePullRequestAction`
      honours them, so a repository can be configured through the API and not through the interface.

  The claim about the API was optimistic: `decideSettings` did not read the merge columns either,
  so they are part of the settings rule now - every-strategy-off is a configuration and a default
  the booleans disallow is stored rather than swapped, both quoted from the model. The screen is a
  "Merging" card on the settings page: three strategy checkboxes, the default, and delete-on-merge.
  Each checkbox is preceded by a hidden same-named `false` field because the router keeps the last
  value of a repeated key - without it an unticked box sends nothing, and nothing means "leave it
  alone", a form that could never turn a strategy off. That mechanical fact is pinned by
  `tests/e2e/merge-settings.test.ts`, which sends the form's bodies byte for byte and reads the
  row back, because it is exactly the kind of fact a router upgrade changes without anything else
  failing.
- [x] Reviewer load and staleness visible to maintainers: which requests have gone unanswered, and
      by whom, as information rather than as a leaderboard

  A "Waiting on reviewers" panel on the pull request list, for readers with `repository:settings`.
  "Not a leaderboard" is enforced by the ordering: rows come oldest-wait first, because the request
  that has waited longest is the one to go and ask about, and ordering by count would rank people -
  a table that reads as "who is slowest" gets routed around, and then nobody looks at it at all.
  Each row is a phrase in the queue's own age words (`2 waiting, oldest 3d`; `agePhrase` is shared
  so the two surfaces cannot describe the same wait two ways), the reading rules are the queue's
  and the badge's (`responded_at IS NULL`, open, not draft), and an empty panel renders nothing
  rather than announcing that nothing is stuck. `tests/e2e/reviewer-load.test.ts` holds the
  ordering, the exclusions, the phrase, and the gate.
- [x] **Coverage in the diff.** If CI uploads a coverage report, mark changed lines that no test
      executes. This changes the question a reviewer asks from "does this look right" to "what
      happens when this is wrong", which is the more useful question.

  The whole vertical: lcov in over `POST /api/repos/coverage` under a new `check:report` ability
  and `checks` token scope - phase 09's "reporting is not pushing" rule, honoured from the first
  reporter - keyed by commit like check runs, so one report serves every pull request at that head
  and a force-push orphans it instead of mislabeling new code. An upload replaces whole: coverage
  is a statement about one run, and merging two runs' opinions would produce a report no run made.
  The mark lands only on added lines the report calls uncovered, on both screens through the one
  renderer, spelled out ("untested") beside an amber edge so the claim survives every palette. The
  honesty rule is most of what the tests hold: no report, a corrupt row, a skipped file all render
  nothing - a marker that defaults to "covered" would be the diff lying about the one thing this
  exists to say.
- [x] Blame on context lines: why this line is here, linking the pull request that introduced it,
      without leaving the diff

  One line, when a reader asks - blame walks history per line, and a file of it on render is the
  slowest thing a review screen can do, so the cost is paid at the moment of curiosity, the
  suggested-reviewers deferral again. The line is blamed at the *merge base*, because that is what
  a context line's left-side number indexes - both diff paths compare three-dot, and a tip-side
  blame would name commits the pull request never showed. The blame-to-pull-request join is two
  honest steps and a stated limit: a squash or rebase tip matches a merged pull request's own
  columns; a commit that rode in behind a merge is found by the first merge on its ancestry path;
  a rebase-merged middle commit matches nothing and the answer is the commit alone - true, and
  better than a guess (a `pull_request_commits` table written at merge time is the eventual fix).
  Surfaced as "Why this line?" on the streamed screen's selection surface, answered inline under
  the row. The conversation page keeps its script-free diff and no blame affordance, on purpose.
- [x] Review drafts survive leaving the page, closing the browser, and coming back on another
      machine. A lost half-written review is the reason reviews get sent as one line. `ReviewDraft`
      holds one per reviewer per pull request, with the path, the side and the range beside the body
      - a draft restored without its anchor is a comment about code it is not about. A draft the
      reader is already typing into wins over one arriving from elsewhere, because taking their words
      away would be the failure this exists to prevent.
- [x] Keyboard-first: next file, next thread, next unresolved, approve, request changes, submit,
      all without the mouse, and a command palette for everything else.

  The missing half was a verdict surface on the files screen - keys can only press controls that
  exist - so the screen grew a drawer carrying the same `ReviewPanel` as the conversation sidebar,
  gated the same way. `v` opens it and puts the caret where the words go; Cmd/Ctrl+Enter submits
  from inside the textarea, the one listener that deliberately fires while typing, scoped to the
  form so it fires nowhere else. Cmd/Ctrl+K is the palette: a static registry of the handlers that
  already exist - files, threads, unresolved, the verdict with a state preselected, the other tabs
  - filtered by a few typed words, arrows and enter, built with textContent throughout. It fires
  while typing too, because reaching the palette from a reply box is the point of having one.

  Navigation is done. `j` and `k` walk the files, `n` and `p` the threads, `N` and `P` the threads
  still unresolved, and `/` opens the filter. The keys are the ones every forge has trained people
  on, so nobody has to learn ours, and they are ignored while the reader is typing - `n` in a reply
  box is the letter n.

  Unresolved is a separate pair rather than a mode because a second round of review is mostly "what
  did I ask for that has not been answered", and walking every thread to find them means reading
  every one somebody already resolved.

  What is left is the verdict: approve, request changes and submit have no keys because the files
  page has no form to submit them from - that surface has to exist before a shortcut can reach it.
  A command palette waits on there being enough commands to be worth searching.
- [x] Tests: a force-push mid-review keeps the incremental diff correct, and classification does not
      hide a logic change inside a rename. Both are the assertion that would fail on a plausible
      wrong implementation, which is why they are the two written down here.

  `tests/e2e/since-last-look.test.ts` builds a repository, moves the base under the branch, rebases,
  force-pushes, and asserts the file whose proposal did not move is *not* put back in front of the
  reader. Every commit sha on the branch is different by then, so an implementation comparing two
  tips names the whole branch and fails.

  `tests/unit/classify.test.ts` puts one real edit among a run of renames and asserts the hunk
  classifies as logic, not as a rename. That is the one failure this feature can cause: a folded
  hunk is a promise that nothing in it needs reading, and it is made inside a diff the reviewer has
  been told is safe to skim.

## Views

- [x] `resources/views/[owner]/[repository]/pulls/index.stx`
- [x] `.../pull/[number].stx` - conversation, commits, checks, and files, as tabs over one page

  Real tabs, real URLs: `?tab=` read from both serving pipelines (`useRoute()` on the frontend,
  the bound `query` under `route.serve()` - the cookie lesson again, for the query string), with
  conversation the default and the diff render loop gated to the files tab, so a hundred-file
  render is never the price of reading a description. The commits tab is `commitsOnBranch`,
  oldest first. **The no-JS diff guarantee moved with the diff**: `review-page.test.ts` now
  fetches `?tab=files`, and `pull-tabs.test.ts` holds the cost model - the conversation tab must
  NOT carry diff rows - as well as the content of each tab.
- [x] `.../pull/[number]/files.stx` - the review screen, and the most important screen in the product
- [x] `.../compare/[...refs].stx`

  `a...b` is the merge-base compare - what `b` proposes, the diff a pull request would show - and
  `a..b` is tip to tip, kept apart and labelled out loud with the honest way out one click away,
  because diffing against the tip is the most common way review UIs mislead and the two texts look
  identical. One name compares against the default branch. **A branch whose name contains a slash -
  `feat/thing...main` - cannot be reached, and it is the router rather than this page:** a catch-all
  matches exactly one segment, so the URL 404s before the view runs. The same bug that stops
  `/tree/main/app/nested`, with the reproduction in [phase 13](./13-mirroring.md). The diff renders
  through the review screen's own renderer, so a compare and the pull request it becomes cannot look
  different, and
  the page carries the open-a-pull-request form (merge-base mode, signed-in, `pull:open`) - the
  address the push pipeline's stack offers point at, with a stacked base opening a stacked pull
  request through open-time detection. The e2e is built on a history where the two modes genuinely
  differ, which is the roadmap's own lesson about tests.
- [x] Components: `ReviewPanel`, `PullRequestHeader`, `MergeBox`, `StackIndicator`,
      `FileTreeSidebar`. `DiffView` and `ReviewThread` were components and are not any more: the
      same markup is needed by the streamed review screen, and a component cannot be called from a
      string. Both now come from `app/Actions/Pull/rows.ts` and `threads.ts`, which is one renderer
      rather than two that drift.

  All extracted, with `StackNav` serving as the stack indicator - it predates this list and does
  the job under a different name. Arrays cross the attribute boundary as JSON and flags as `'1'`
  or `''`, per the lessons this file already records. `ReviewPanel` also grew the verdict form -
  approve, request changes, comment, and a body, posting to the same endpoint every client uses -
  which is the surface the keyboard-first item names as its missing prerequisite.
- [x] Keyboard navigation through files and threads, and submitting a review without the mouse
- [x] The diff renders on the server; the browser gets HTML, not a diff library and a JSON payload.
      The architecture of [phase 14](./14-diff-engine.md), defended on the marketing site, and held
      to by `tests/e2e/review-page.test.ts`, which fetches the page with nothing to run a script and
      asserts the rows, the syntax tokens and the review threads are in the markup.

## Stacked pull requests

The workflow Meta built Phabricator around and Google calls chaining, described in
[The Pragmatic Engineer](https://newsletter.pragmaticengineer.com/p/stacked-diffs), and shipped by
GitHub in [public preview](https://github.blog/changelog/2026-07-30-stacked-pull-requests-are-now-in-public-preview/)
in July 2026. Both agree on the mechanics, so this follows them rather than inventing a third model.

- [x] A stack is detected from branch topology: opening against another open pull request's branch
      is what makes it stacked. No naming scheme, no metadata file.
- [x] Each member diffs against its parent, so it shows only its own layer
- [x] Merging a member lands it and every unmerged layer below it, rather than refusing. Refusing
      is the wrong end of the stick: the merge takes those commits along regardless, so the honest
      thing is to land them and say so. (`landableThrough`)
- [x] Landing a whole stack in one action, bottom first, stopping at the first member that is not
      ready and reporting how far it got (`MergeStackAction`, `POST /api/repos/pulls/merge-stack`)
- [x] Children retarget automatically when a parent lands (`retargetStack`)
- [x] Orphan detection: a parent closed without merging, a parent that no longer exists, or a child
      that no longer sits on its parent's branch (`orphanReason`)
- [x] Which member below is holding this one up, named rather than described (`blockedBy`)
- [x] A stack map component showing position, state per layer, and where you are (`StackNav.stx`)
- [x] Wire `StackNav` into the review view. Two things had to be right: an array does not survive
      an stx attribute as itself (it stringifies, so the list is passed as JSON and parsed in the
      component), and an attribute arrives as a string, so the current id is coerced before it is
      compared with numbers.
- [x] Automatic rebase of higher layers when a lower one lands, beyond retargeting

  Retargeting moves a child's base; restacking (`restack.ts`) moves its *branch*: the child's own
  commits - the range from the parent's old head, which excludes everything the parent landed -
  replayed onto the merge result, and the child's ref moved there guarded by its old head, so a
  push mid-restack wins and the restack refuses rather than discards. A replay that cannot apply
  leaves the branch alone: a conflict is the one case where a human has to decide what the change
  means now. Squash is the strategy that makes this matter - the parent's original commits never
  reach the base, and an unrestacked child re-shows the parent's work in its own diff forever.

  The replay goes through `replayOnto` in `app/Actions/Git/git.ts`, and it is worth reading why.
  This was the second of two callers written against `git replay` printing its ref update and
  applying nothing, which is how it behaved until git 2.54 made applying the default. The rebase
  merge strategy lost its compare-and-swap; **this one was worse.** `--advance` is pointed at the
  *base* branch on purpose, because the only thing wanted from the replay is the sha of the child's
  commits rebuilt on the base tip - so under the new default it moves `main` to the child's commits,
  with no merge, no review and no guard. One helper now, so a third caller cannot get it wrong.

  Two latent bugs surfaced on the way. Retargeting changed `base_branch` and left `base_sha` at the
  parent's old head, and `performMerge` guards its update-ref on the row's `base_sha` - so merging
  *any* retargeted child was refused as "the base moved", because it had, at retarget time, and
  nothing had said so. Both retarget sites now move the sha with the branch. And
  `findRepositoryByPath` never carried the merge-settings columns (written up under auto-merge).

- [x] Merge queue support for stacks

  The queue falls out of composition rather than existing as a thing: arming stack members is
  enqueueing them. An armed child is blocked by its unmerged parent (the merge action's own rule);
  the parent landing retargets, restacks, and attempts the child, whose own arm fires the moment
  its requirements hold - so an approved, armed stack lands bottom-up in order with nobody pressing
  merge, and a member that is not ready simply holds its layer and everything above it.
  `tests/e2e/stack-restack.test.ts` holds the whole arc: the armed child waiting behind the parent,
  the approval cascade landing both in order, the child's branch genuinely rebased before it
  merged, and its commit on the base exactly once.

## Known issues

- [x] A merge blocked by a failing required check is reachable on a seeded instance, which it was
      not. That is the state the whole gating feature exists for, and the intersection that produces
      it came out empty every time: outcomes are assigned by position across every pull request,
      branch rules exist on only some repositories, and every open pull request in a guarded
      repository happened to have passing checks. `Pipelines` now makes the first open pull request
      in a repository that gates on checks fail, so the state always exists somewhere.

      Confirmed by signing in and reading the page, because that is the only way this one can be
      confirmed:

      ```
      MERGE - This cannot be merged yet.
        2 more approvals are required
        1 review thread must be resolved
        Required check failed: test
      ```

      All three blockers enumerated together, with `Required` against the checks that gate. The same
      pass also confirmed the opposite reading is correct rather than a bug: on a repository with no
      branch rule the merge box says "Everything checks out" while two checks have failed, which is
      right, because nothing there is required and the checks tab says so in as many words.
- [x] And the three pull requests in the stack demonstration have an author. `StackedChange` never
      set `author_id`, so they were the only three of thirty-seven without one, and the list and the
      header both read "opened 18 minutes ago by **someone**" on the one repository built to show
      the product off. Nothing errored: a null author has a fallback, and the fallback is the word
      "someone".

- [x] `(repository_id, number)` is unique on `pull_requests` and on `issues`, in both dialect
      corpora. The invariant is a URL: the page resolves a number with a single
      `where number = ...`, so a duplicate does not error, it makes one of the two changes
      permanently unreachable. `allocateNumber` in `app/Actions/Repo/authorize.ts` already
      guaranteed it for the interface - a compare-and-swap on `repositories.issue_counter`, shared
      between issues and pull requests, so two rows cannot be handed one number - and this is the
      schema saying so for every write path that does not go through it.
- [x] Which found four of those paths, all in seeded data, none of which the interface could have
      produced:
  - [x] The `number` factories were `faker.number.int({ min: 1, max: 200 })`, so one repository held
        two changes numbered 166 and another held issue 96 beside pull request 96. A factory cannot
        ask what a repository has already used (stacksjs/stacks#2951), so the numbering moved to
        `database/seeders/IssueNumbers.ts`, which lays one sequence over both tables per repository
        and sets the counter to match. At order 10, before everything that reads a number:
        `TimelineEntries` stores a sibling's, `RepositoryGit` puts it in a branch name, `Pipelines`
        keys off the commit that branch points at.
  - [x] It renumbers in two passes, because assigning final numbers one row at a time collides with
        the index halfway through - one row holding 5 while another is on its way to it. Rows that
        move are parked above every number in use and then brought down, which is the index doing
        its job and the reason the seeder failed the moment the index landed.
  - [x] `StackedChange` numbered its changes correctly, by reading the highest and incrementing, and
        never wrote `repositories.issue_counter`. It creates the repository, so the counter stayed
        at 0 and the next pull request opened there through the interface would have been handed
        number 1, which the stack already held. Before the index that was a second change on an
        occupied number; now it is a failed insert, which is better and still wrong.
  - [x] And a pre-existing one the index did not cause but did expose:
        `repositories_owner_name_index` has been unique over `(owner_type, owner_id, name)` since
        August, while the name factory drew from about twenty `faker.hacker.noun()` values against
        an `owner_id` factory picking from four. Eight repositories collide on that pairing more
        often than not, and when they do the batch is rejected: one seed produced a single
        repository, no issues at all, and twenty-five consequent failures in the models hanging off
        them. It had passed for weeks on luck. The name now carries a short random suffix, the same
        fix the `User` and `Organization` handles needed.
- [x] Both corpora, which is the part the tooling does not help with. `generate:migrations` only
      updates the connection it is run against (stacksjs/stacks#2949), so the MySQL half needs a
      MySQL database built from `database/migrations/mysql` first, exactly as CI does it, and then a
      second generation against that connection. Three files each side, index-only and symmetric.

- [x] The pull request view rendered its not-found branch against seeded data. Two causes, both
      now fixed: a multi-line `import` in a `<script server>` block silently broke the whole
      script (fixed upstream in stx v0.2.126), and `innerJoin` was called with three arguments
      where the query builder takes four, `(table, left, operator, right)`. The thrown error was
      swallowed and the page rendered with every variable undefined; `STX_DEBUG=1` surfaces it.
- [x] Seeded pull requests had no bare repository behind them, so the diff was legitimately empty.
      `./buddy seed:demo` now writes a real repository (two commits on `main`, three on a branch)
      and takes the shas from git rather than inventing them. It is idempotent, so running it twice
      reports what exists instead of duplicating.
- [x] With a real diff behind it, the review screen turned out to render nothing, for four separate
      reasons. Each is worth recording because each fails silently:
  - [x] `file="{{ file }}"` is string interpolation, so the object arrived as `[object Object]` and
        every field read as empty. `:file="file"` passes the value. Scalars survive either form,
        which is what let the mistake through review.
  - [x] `hidden="{{ collapsed }}"` rendered `hidden="false"`, and `hidden` is a boolean attribute:
        present at all means hidden. Every diff on the page was invisible. It is a class now.
  - [x] `tokensFor` and `threadsAt` were called inside `DiffView`, which has no `<script>` block and
        so imports nothing. They were undefined, and `@foreach` over undefined reported "is not
        iterable" into an HTML comment rather than anywhere anybody would look. The tokens and
        threads are attached to each line in the view, where the imports are, which also does the
        work once per line rather than once per render.
  - [x] The code cell is `white-space: pre`, so the template's own indentation was printed and every
        line started a dozen columns in
- [x] A `files.stx` route. The diff used to live behind a tab on the conversation page, so there was
      no way to link somebody to the review screen itself. It is now
      `/{owner}/{repository}/pull/{number}/files`, and it renders through the streamed engine from
      [phase 14](./14-diff-engine.md) rather than as a whole page.

- [x] **The review queue linked off the site.** `repositories.owner_id` is polymorphic on
  `owner_type` and the queue's SQL resolved it through `users` alone, so an organization-owned
  repository matched nothing. It is a LEFT JOIN, so the row still came back, and the null handle
  became the empty string one map later: `/${owner}/${repository}/pull/N/files` rendered as
  `//repository/pull/N/files`.

  That is not a broken link, it is a link somewhere else. A leading `//` is protocol-relative, so
  the browser reads the next segment as a **hostname** and pressing it leaves the instance for a
  host named after one of its own repositories. Seven of this instance's fifty-four repositories
  are organization-owned, and each one with a review outstanding was such a link, on the page the
  product opens to. Found by reading the accessibility tree of `/reviews` while verifying something
  else, which is the only reason it surfaced at all: it renders as an ordinary link and fails only
  when pressed.

  Fixed in three places, because they fail independently:

  - `app/Actions/Pull/queue.ts` joins `organizations` as well and coalesces the two handles. This
    was the bug.
  - `resources/views/reviews.stx` builds the path from the segments that exist rather than
    interpolating whatever it was handed. A blank segment should cost somebody a 404 on this site,
    not hand them to a stranger's host.
  - `app/Actions/Explore/explore.ts` drops a repository whose owner it could not resolve, which is
    what `ownerHandles` already claimed happened and did not: it fell back to `''` and returned the
    row, so explore and discover had the same latent shape from a different direction.

  `tests/e2e/review-queue-owner.test.ts` covers both halves, and was run against the old code
  first: the handle came back `""` and the page carried off-site hrefs. The page assertion is
  written over every `href` on it rather than the one row the test creates, because the failure is
  a shape and a test that checked only its own row would pass while the rest of the page still
  pointed away.

- [x] **A pull request has a conversation.** The page had a description and nothing else: no
  comments, no history, and no way to add either. `CommentOnIssueAction` answered `No such issue`
  for every pull request number ever handed to it, because it resolves a number through the
  `issues` table and nothing wrote a row there for a change. Phase 3 writes that row now, and this
  is the half you can see.

  It renders `IssueThread`, which is the component the issue page already uses and which says in
  its own header that "the pull request page is the reason this is a component at all". What it
  could not cover was the eighty lines of reading and shaping in front of it, so the second screen
  would have got exactly the copy the component exists to prevent. That moved to
  `resources/functions/conversation.ts` and both pages call it.

  **The two subjects are named separately, and that is not ceremony.** A change's comments hang off
  the `issues` row behind it, because that is the row a number resolves to and the row the comment
  endpoint writes against. Its history hangs off the change itself, as `subject_type:
  'pull_request'`, because `crossReferences` has recorded it that way since before the shadow row
  existed. Passing one id would have rendered one of the two empty, and silently.

  **Submitting a comment used to leave you looking at JSON**, and had done since the issue page
  shipped. Both boxes are plain forms because the pages run no client-side JavaScript, so there is
  nothing to catch a 201 and re-render with it: the comment saved, and the reader got
  `{"id":205,...}` and the back button. `CommentOnIssueAction` answers a browser with a 303 to the
  page and the new comment's anchor now, the same shape `LogoutAction` uses, decided by the same
  `wantsHtml`. An API client is unaffected, which is exactly why the suite never noticed.

  Driven in a browser end to end: signed in, commented twice, landed back on
  `/pull/1#comment-206` with both comments in place, and checked the issue page still renders its
  own conversation after the extraction, reactions and counts included.

  **Reactions work on a change, and pressing one no longer strands you either.** Driven through
  the picker on a pull request: the eight buttons open from `?react=body`, a press records, a
  second press removes it, and the counts render. It resolves through the same shadow row, since
  `ReactAction` reads the number out of `issues` exactly as the comment endpoint does.

  It had the same JSON problem, and for the same reason - every reaction is its own single-button
  form - so it answered `{"number":1,"comment_id":null,"content":"rocket","reacted":true}` and left
  the reader there. It redirects to the post that was reacted to rather than the top of the page:
  a two-hundred-comment conversation that scrolls back to the beginning every time somebody presses
  an emoji would be worse than no redirect at all. Checked on an issue as well as a change, since
  the two share the endpoint.

  **One regression nearly shipped, and the suite caught it.** The first version treated a missing
  shadow row as "no conversation" and returned an empty opening post with it - so a change without
  one lost its **description**, not just its comments. That is not a corner: a mirrored pull
  request is created by `ImportRepositoryJob`, which writes no shadow row, and so is every change
  on an instance that has not run the backfill. `tests/e2e/pull-tabs.test.ts` failed on
  `description</strong>` being absent, which is exactly what it is for. The opening post is the
  change's own body now and never consults that row; only comments and body reactions do.

## Audit, December 2026

A read-only audit of the review surface, then fixes. Each line is one defect that shipped.

- [x] **A glob branch rule protected pushes and nothing else.** Every merge path, the pull request
  page and the deploy gate looked rules up with `pattern = base_branch`, while the push gate has
  always matched `release/*` and taken the most restrictive of every matching rule. A pull request
  into `release/1.0` merged past required approvals, checks and push restrictions. All of them now
  read `protectionFor` (`Pull/branchProtection.ts`), which folds the matching rules the way the push
  gate does, and a writer has to satisfy every push restriction in force.
- [x] **A stack merge skipped the base branch's rules above the bottom member.** Blockers were
  computed against each member's own base, a feature branch nobody protects, and members were then
  retargeted onto main and merged with no second look. Rules are now read for the branch the stack
  lands on, re-checked per member right before it merges, with the strategy actually in use and the
  repository's allowed strategies; the default strategy is the repository's, not `merge`; and the
  stack is loaded with `loadStackRows` rather than every pull request in the repository.
- [x] **Anybody signed in could approve, or block, a pull request in a public repository.**
  `pull:review` is read-level, and every reader's latest verdict counted. Only reviewers who could
  merge the change themselves move the gate now (`Pull/reviewAuthority.ts`); everyone else's review
  stays on the page as a review.
- [x] **A team review request read as a user's.** `pull_request_reviewers` holds team rows too, and
  the queue, the badge count, reviewer load and suggestions matched on `reviewer_id` alone: user 7
  saw a private pull request a team 7 was asked to review, and answered that team's request by
  reviewing anything. Every user-meaning query filters `reviewer_type = 'user'`.
- [x] **`base_sha` was written once and never again.** Merge one of two pull requests into main and
  the other kept the old tip: "clean" while it conflicted with main as it is, and refused with "the
  base branch moved" until retargeted by hand. A push to a branch now advances `base_sha` on every
  open pull request into it, and the merge reads the live base tip.
- [x] **Reopening kept a stale head**, so a merge after close, push, reopen landed the old commits
  and silently dropped the new ones. Reopen takes the branch as it is now.
- [x] **The Resolve, Unresolve and Reply buttons under every thread could not work.** The form
  posted to a PUT-only route, sent no `owner`/`repo`/`number` so authorization answered 404, and
  `Boolean('false')` made Unresolve resolve. The form carries the pull request, the route takes POST,
  and `resolved` is read as a flag.
- [x] **A locked conversation still took line comments and review bodies.** Both now honour the
  shadow row's lock as issue comments do.
- [x] **Retargeting could make a stack cycle**, B on A and then A onto B's head, with neither ever
  mergeable. Refused when the proposed parent is stacked on the pull request.
- [x] **Inline comments were unbounded**: any number per review, any length, and a negative
  `start_line` accepted. Capped at 200 per review and the draft limit per body.
- [x] **Review comments never recorded their review**, although the column existed.
- [x] **Repeating a review request, or closing a closed pull request, notified again.**
- [x] **A pull request title had no length limit**, and past 500 the insert failed as a 500.
- [x] **The pull request list read every row, bodies included, for every page.** The keyset
  boundary is in SQL now, as two segments the way the issue list does it, selecting only the
  columns the list shows; cursor values are ISO rather than `String(date)`.
- [x] **Deploy and check links accepted any scheme.** A token that can report a check could put a
  `javascript:` link on the pull request page. Only http and https are stored or rendered
  (`Support/links.ts`).
- [x] **Draft autosave sent one request per keystroke**, and a late one could land after the clear
  and bring a posted comment's draft back. Saves wait for a pause in typing, a newer one aborts the
  one in flight, and clearing cancels anything waiting.

## Second audit

Fixes from the second whole-codebase audit, each with a test that failed before it.

- [x] A comment review is not a verdict: it neither lifts a reviewer's change request nor drops their approval
- [x] Dismissing a review leaves the reviewer with no verdict, rather than reviving the review it replaced
- [x] A merge refuses when the head branch has moved past the pull request, and deletes the head branch only if it still points at what was merged
- [x] A late or retried push job cannot move a pull request back to an older head
- [x] A review thread on the base side stays on its base line when the branch moves, and thread tracking reads at most 16 MB of diff per older head
- [x] CODEOWNERS asks only people who can read the repository, and the review queue and its badge leave out repositories the person can no longer read
- [x] Retargeting a pull request to a new base dismisses its approvals, asks those reviewers again, disarms auto-merge and resets mergeability
- [x] A squash merge names the pull request's author as author and whoever merged it as committer
- [x] Delete on merge keeps a head branch whose rule forbids deletion, and one another open pull request is proposed against
- [x] The files screen counts approvals with `approvalsSatisfied`, `reviewersWithAuthority` and `machineAccountsAmong`, as the conversation tab and the merge do, so a reader's approval no longer reads as two of two in one drawer and one of two everywhere else
- [x] The merge box offers the strategies the repository allows, its default first, and computes its blockers for the strategy it offers rather than always for a merge commit
- [x] The pull request and compare pages read git through the canonical path `repositoryForView` resolves, not the URL's spelling of the name
- [x] Merging a whole stack settles each member's issue row, closes the issues each description says it fixes, and emits `pr:merged` for each, as merging them one at a time does (`closeReferenced` is shared)
- [x] A child rebased onto the new base after its parent merges announces its new head as `pr:synchronized`, so its checks run on the rebased head and a reviewing agent learns its review is of an older one
