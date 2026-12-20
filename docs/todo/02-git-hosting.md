# 02 - Git hosting

Actually hosting git: repositories on disk, the wire protocol, and reading code in a browser.

The rule for this whole phase: **the system git binary does the git work.** It is a declared pantry
dependency. Do not add a git library, and do not reimplement packfile handling in TypeScript. Every
path that touches a repository on disk goes through `app/Actions/Git/`, so the storage layout stays
known to exactly one place.

## Storage

- [x] Bare repositories at `storage/repos/{owner}/{repository}.git`
- [x] `repositories.disk_path` names the directory that exists. The model factory invents one, and
      54 of 106 rows were carrying a path that named a **different** repository. Not cosmetic,
      because the column is read rather than merely stored: `app/Actions/Git/hooks.ts` looks a
      repository *up* by it, so a push could not find the repository it had just been pushed to,
      and `DiffConflictsAction` hands it straight to git. Both seeders that create repositories set
      it now, from the resolver rather than from faker.
- [x] The seeded branch names stopped compounding. `RepositoryGit` derived a pull request's branch
      as `${stored}-${number}` from the column the same loop then wrote it to, so every reseed
      appended the number again: nine runs turned `feature/card` into
      `feature/card-45-45-45-45-45-45-45-45-45` on 202 of 242 changes, and left eight dead branches
      per change behind for the branch list to show - 1044 refs where there should have been 35.
      The guard that should have caught it on run two compared against a `head_sha` the query did
      not select, so it was comparing every sha against the string "undefined". A seeder is re-run
      by definition, so a value it computes from a column it also writes has to be a fixed point;
      `headBranchFor` strips the suffix before appending it, and `tests/unit/seed-head-branch.test.ts`
      holds that property.
- [x] A seeded instance is browsable without signing in. `visibility` was a 50/50 coin flip per row
      and over eight rows that is not a spread: one seed came out seven private, which put every
      issue in the database behind a permission check and left an anonymous visitor with two
      repositories and not one issue, pull request or review. Weighting it towards public then came
      out nine public and nothing to exercise the permission path. Neither is broken - a private
      repository correctly answers 404 to a stranger - which is what made it invisible. The model
      writes `public` and `RepositoryOwners` makes every third repository private, keyed on the
      row's own id so a repository's visibility is decided once: keying on position drifted, because
      `StackedChange` adds a repository later and the stack demonstration quietly went private on
      the second seed.
- [x] One helper that resolves an owner and repository name to an absolute path, rejecting `..`,
      absolute paths, and anything that escapes the root (`app/Actions/Git/storage.ts`). Every other
      caller uses it, and the resolved path is checked against the root a second time, so if the
      allowlist and the resolution ever disagree the allowlist is what is wrong.
- [x] `git init --bare` on creation, with `core.hooksPath` pointed at a shared hook directory. One
      shared directory rather than a copy of the scripts in every repository: copies drift, and the
      repositories nobody pushes to would keep whichever version they were created with, which is
      exactly where a silent failure goes unnoticed longest. `buddy git:hooks` writes them and
      repoints every repository, which is the deploy step after an upgrade.
- [x] Repository size accounting, updated after receives and after a fork. From
      `git count-objects -v` rather than `du`: forks share their objects through hardlinks, so `du`
      counts the same bytes once per fork and a hundred forks look like a hundred times the disk
- [x] Deleting a repository moves it aside with a timestamp rather than unlinking, so an accidental
      delete is recoverable for a retention window. The database work happens first: a failure then
      is a delete that did not happen, where the other order leaves a repository that is gone from
      disk and still listed
- [x] A retention sweep that removes `storage/repos-deleted/` entries older than the window, at
      thirty days - longer than a holiday, which is the case that matters. A directory whose name
      the sweep cannot read is **never** removed: the bytes in there are the last copy, so anything
      unexpected is a reason for a person to look rather than a reason to delete

## Models

- [x] `app/Models/Repository.ts`: polymorphic `owner` (user or organization), `name`, `slug`,
      `description`, `visibility` (public, private, internal), `default_branch`, `is_fork`,
      `parent_id`, `is_archived`, `is_template`, `size_kb`, `stars_count`, `forks_count`,
      `open_issues_count`, `pushed_at`
- [x] Unique constraint on `(owner_type, owner_id, name)`, and on `(repository_id, user_id)` for
      stars, watches and collaborators
- [x] Counter columns are denormalized on purpose; every writer updates them in the same transaction
      as the row it counts. They are recomputed rather than incremented - see
      `app/Actions/Repo/counters.ts` for why an increment nobody can verify is an increment that has
      been wrong since it was written. What keeps this true is `tests/unit/repo-counters.test.ts`,
      which reads the action and job sources, finds the writes that change something counted, and
      insists the same file recounts it: a denormalized counter does not go wrong in the arithmetic,
      it goes wrong at the eighth call site somebody adds without knowing the other seven exist.
      **It found one on its first run.** `MirrorMetadataSyncJob` imported a mirror's issues -
      hundreds at once, and the upstream's closes between runs - and never recounted, so a mirrored
      repository read `0 open issues` however many it had. Nobody files that as a bug, because it
      looks exactly like a repository with no issues
- [x] `app/Models/RepoCollaborator.ts`: `repository_id`, `user_id`, `permission`, and
      `POST /api/repos/collaborators` to write one. The table was read by the access checks from the
      start and written by nothing, so a personal repository could not be shared with anybody at all
      - the team grant covers only repositories an organization owns, which leaves out what a
      self-hosted instance is mostly made of. Behind `collaborator:manage`, the *admin* rung rather
      than maintain, because this endpoint can hand somebody `admin` in one request where reaching
      the same thing through a team takes a team to exist and somebody to be put in it.
- [x] `app/Models/Star.ts`, `app/Models/Watch.ts` with a `subscription` level (all, participating,
      ignore)
- [x] `app/Models/ProtectedBranch.ts`: pattern, required approvals, dismiss stale reviews, required
      status checks, restrict who can push, allow force push, allow deletion
- [x] `app/Models/RepoTopic.ts`, normalised to lower case with spaces as dashes so `TypeScript` and
      `typescript` are one topic. A row per topic rather than a list on the repository, because the
      query that justifies a topic runs the other way - every repository tagged `rust` - and a
      comma-joined string cannot be indexed for it
- [x] `app/Models/Release.ts` and `app/Models/ReleaseAsset.ts`, **published from the framework
      default** (`buddy publish:model Release`) and extended rather than written fresh. A userland
      model replaces a framework default instead of merging with it, so a hand-written one emitted
      `ALTER TABLE releases DROP COLUMN version` while the framework's own dashboard actions went on
      selecting it. Every framework column is still there, and where the two mean the same thing the
      framework's is used rather than duplicated: `version` is the tag, `status` is draft or
      published so there is no second flag to disagree with it, `notes` is the body, `author` sits
      beside `user_id`. Only `type` changed, from required to optional - a git tag is not a decision
      about major, minor or patch
- [x] Fixed upstream so nobody else finds it the hard way: `buddy generate:migrations` now refuses to
      write a migration that drops columns from a table a userland model took over from a framework
      default, naming the columns and pointing at `buddy publish:model`
      (`storage/framework/core/database/src/shadowed-models.ts` in the Stacks checkout).
      `STACKS_ALLOW_SHADOW_DROPS=1` for somebody who means it
- [x] A release is a tag plus notes, so the tag has to exist first. Creating it here was the
      alternative and is worse: it makes publishing a release something that changes what a clone
      contains. Deleting a release leaves the tag alone for the same reason
- [x] `target_sha` is recorded at publication rather than resolved on read, because a tag can be
      moved - and a release whose notes describe a commit nobody can name again is worth less than
      no release
- [x] "Latest" is the highest version, not the most recently published. Sorting by date is the
      obvious implementation and is wrong in the case that matters: a patch backported to an old
      branch and published today would become the version every install script fetches. Drafts and
      prereleases are never latest, and `v1.10.0` outranks `v1.9.0`
- [x] Uploading and serving release assets. Simpler rules than an issue attachment and deliberately
      stricter: an attachment is often a screenshot somebody wants to see inline, so that module has
      to decide which types are safe to render. A release asset is a compiled artefact somebody
      downloads and runs, so there is no allowlist to get wrong - every asset goes out as an opaque
      download with `nosniff`, whatever it is called. A SHA-256 is recorded on upload and published
      beside the file, because a checksum nobody can see is a checksum nobody can check
- [x] A name is refused rather than replaced when it is already taken on that release: an asset name
      is what an install script fetches, and quietly swapping the bytes under a published name is
      the worst version of that endpoint
- [x] A draft's assets are not downloadable by anybody who cannot see the draft, and answer 404
      rather than 403 - the existence of an unannounced release is exactly what a draft is keeping

## Smart HTTP

- [x] `routes/git.ts`, registered in `app/Routes.ts` with an empty prefix so URLs are
      `/{owner}/{repository}.git/...`
- [x] `GET /{owner}/{repository}.git/info/refs?service=git-upload-pack` (clone and fetch discovery)
- [x] `POST /{owner}/{repository}.git/git-upload-pack`
- [x] `POST /{owner}/{repository}.git/git-receive-pack`
- [x] Stream request and response bodies. Buffering a packfile is how this breaks on a real
      repository, and it will pass every test written against a small one.
- [x] **Name the repository as the service's own argument, never `.`.** `upload-pack` and
      `receive-pack` take the repository positionally and resolve it themselves; they do not read
      `--git-dir`. Passing `.` made every request operate on the server process's working directory,
      which is the application's own checkout - so a clone of any URL served the forge's source, a
      clone of a *private* repository served it too (the permission check passes on the repository
      that was asked for, and a different one is handed over), and a push wrote its refs into the
      application's repository. Nothing about it looked wrong: the protocol is spoken correctly,
      `git clone` succeeds and checks out a real tree, `git push` reports a new branch. Found by
      asking not "did the clone work" but "which repository did it clone".
- [x] HTTP basic auth: username plus access token. Password login over git is not accepted.
      This authenticated against a `personal_access_tokens` table that no migration ever created, so
      every authenticated git request failed on a missing relation. It now goes through the access
      tokens from [phase 1](./01-foundation.md#access-tokens), and the token's own grants decide
      the answer: a read-only token belonging to a maintainer cannot push, and a token scoped to two
      repositories cannot touch a third. The username is not checked, because the token already
      names its owner and treating it as meaningful would fail a correct token for a cosmetic
      reason.
- [x] Anonymous read for public repositories; everything else authenticates. Verified against a
      real client: a public repository clones anonymously, a private one answers 404 rather than 403
      so its existence is not confirmed, a read-only token can fetch and is refused a push, and an
      anonymous push is refused. Worth knowing when testing this by hand - `git` will silently reuse
      a credential from the system keychain, so an "anonymous" push that succeeds may not be
      anonymous. `-c credential.helper=` is what makes the test mean anything.
- [x] Correct content types and the `no-cache` headers git expects. git caches aggressively
      otherwise, and a stale ref advertisement makes a fetch quietly miss commits.
- [x] Tests: the argument rule above, checked the way the bug would have been caught - run the real
      command from inside a *different* repository and assert the answer belongs to the one that was
      named. Both directions, so it cannot pass by accident, plus the old behaviour pinned as a
      demonstration of why it was invisible.
- [x] Verified by hand against a live server: shallow clone, full clone, incremental fetch, push,
      and the hook chain firing through the HTTP path (`pushed_at` moves, which is the end-to-end
      proof that the push reached the application).
- [x] The same as an automated end-to-end test (`tests/e2e/git-http.test.ts`). It boots the router
      on an ephemeral port, creates a repository behind a row, and drives the real `git` client
      through clone, push and fetch - plus the JSON API on the same server. It skips itself, loudly,
      without a database, and CI now has Postgres so it does not skip there. Two things it cost:
      the git driver has to be **async**, because a synchronous child blocks the very event loop
      the in-process server answers on and `git clone` then waits sixty seconds for a response
      nobody can write; and the run's hooks go in a directory of its own, because installing into
      the shared one repoints every repository on the machine at a server that stops existing when
      the file finishes
- [x] A repository large enough that streaming matters, as a test rather than by inspection. Every
      other test in that file would pass against a server that read the whole pack into memory and
      then wrote it, because the fixture is three files; the failure that matters appears on
      somebody's real repository, where buffering means one clone holds hundreds of megabytes and
      ten concurrent clones take the process down. So it pushes and clones ~7.5 MB of random
      content - random so nothing delta-compresses the question away - checks it comes back byte
      for byte through `fsck` and a full file comparison, and then reads the wire directly, because
      `git clone` cannot say *how* the bytes arrived. Two things separate streaming from buffering
      and both are asserted: the response declares no `Content-Length`, since a server that knows
      the length has already built the whole thing, and the first bytes arrive well before the last
      rather than everything landing at once at the end

- [x] **`bun test` walked the whole project looking for test files**, `pantry/` included - a package
      tree of hundreds of thousands of files. It follows the symlinks it finds, and once a few
      hundred are open the process is out of file descriptors: the next `spawn` fails `EBADF`, and
      every test that shells out to git fails with it. Thirty-five of them did, in code nothing had
      touched. Reproduced down to **one directory of 800 symlinks anywhere under the project root**,
      needing no import by anything, and fixed by `root = "tests"` in `bunfig.toml` - the tests are
      in `tests/`, and a test runner has no business reading a dependency tree. `bun run` was never
      affected, because it resolves modules rather than scanning for files, which is why the
      application worked while the suite did not

## Receiving a push

- [x] Post-receive hook posts ref updates back to the application. A hook rather than diffing the
      refs either side of `receive-pack`, which is simpler and wrong twice: two pushes to one
      repository interleave, and the answer would only exist for pushes arriving over HTTP. git
      hands a hook the exact updates, and it fires for a push over SSH and for one made on the
      server by hand. It posts to loopback with a shared secret, and the secret gets the request
      *heard* and nothing more - every ref line is re-parsed and shape-checked, and the repository
      is resolved from its path on disk rather than from a name in the body.
- [x] `app/Jobs/ProcessPushJob.ts` on the `git` queue, doing the work asynchronously. The hook runs
      inside `git push` with somebody standing at a prompt, so nothing that walks commits belongs
      in it:
  - [x] Update `pushed_at` and the default branch when it moves. The default branch is only ever
        *adopted* on the first push into an empty repository, where the row says `main` and the
        pusher pushed `master`. Any other time, a push that could repoint it is a push that can
        change what everybody sees when they open the repository.
  - [x] Refresh open pull requests whose head branch changed: the head sha is brought up to date
        and the mergeable state is marked unknown. Recomputing mergeability needs a merge
        simulation and stays where it was; what matters here is that nothing shows a stale "no
        conflicts" against a branch that has moved, because a wrong green is worse than no green.
  - [x] Close issues referenced by closing keywords in the pushed commits, on the same terms a
        merge closes one: this repository only, issues only. No actor is recorded - a commit's
        author is free text that anybody can set, and attributing a close to a local account on
        the strength of one would put words in somebody's mouth.
  - [x] Emit `push:received` for webhooks, notifications, and the activity feed
  - [x] Queue a search reindex. Phase 6 built the index, and `ProcessPushJob` has dispatched
        `IndexRepositoryJob` since; what was missing was anything proving it. The rest of
        `tests/e2e/search-push-reindex.test.ts` exercises the job directly, so deleting the
        dispatch left the file green while "recently active" quietly became "recently reindexed" -
        the exact failure its own header describes. The dispatch is asserted now, and checked by
        removing it and watching the test fail. Asserted on the dispatch rather than on the index
        because whether the job runs inline or waits for a worker is the queue driver's business;
        *queueing* it is what this box claims and it is true under both.
- [x] Enforce protected branch rules at receive time, rejecting the push with a message git shows
      the user. A *pre*-receive hook, because receive time is the only moment where refusing is
      worth anything: once the ref is written the dropped commits are unreachable and everybody who
      fetches has the rewritten history. Whether a push is a force push is asked of git rather than
      of the client - `--force` is a flag somebody chose to send, dropping history is what actually
      happened. The hook used to fail *open*, on the reasoning that branch protection is a guard
      rail; it now fails closed (see the second audit below), because the same gate runs secret
      scanning, malware scanning and push restrictions, and an outage waved all of them through.
- [x] Manage the rules, rather than only enforce them. `POST /api/repos/protected-branches`, behind
      `branch:protect` - an ability that had been in `app/Permissions.ts` and `app/TokenScopes.ts`
      since the permission table was written and was checked by nothing, because the endpoint it
      described did not exist. Until this, the only way to protect a branch was an `INSERT` by hand,
      which made the enforcement above a feature nobody could turn on. Upserted on the pattern, since
      two rules for `main` would make the answer depend on which came back first and the enforcement
      reads every match - so the looser of the two is the one somebody discovers. A pattern that
      could never match a branch name is refused rather than stored: a rule that silently protects
      nothing is worse than no rule, because the settings page shows it and everybody believes it.
      Creating, changing and removing one are all in the audit log, and the removal is the one that
      matters - a force push at an *unprotected* branch is an ordinary push and is recorded nowhere,
      so "remove the rule, rewrite the history, put it back" leaves no trace unless the removal does.
- [x] The rest of what a branch protection call describes. A rule now carries `require_up_to_date`
      (GitHub's `required_status_checks.strict`), `enforce_admins`, and `push_restrictions` - the
      three knobs in a `PUT /repos/{owner}/{repo}/branches/{branch}/protection` payload that had
      nowhere to land, next to the required approvals, dismissal, checks, force pushes and deletions
      that already did. Each of the three decides the same way at the push gate and at the merge,
      because a restriction enforced on one door has a button beside it. Two defaults are chosen
      against GitHub's and both for the same reason - a migration must not weaken a rule somebody
      already wrote. `enforce_admins` defaults to **on**, since every rule on every instance was
      written when there was no bypass at all and a column defaulting to off would hand every
      administrator a silent exemption the day it ran; and an unreadable `push_restrictions` reads
      as unrestricted rather than as "nobody", which is the opposite of how an unreadable check list
      is read, because the failure there is a weakened rule and the failure here is a branch nobody
      can write to including whoever would fix the row. A push whose actor cannot be identified is
      refused at a restricted branch, which is the one rule in the file that fails closed - and to
      make that answerable at all, `git-receive-pack` over HTTP now carries the pusher's id into the
      hook environment the way the SSH daemon always has. Until that, a push over HTTPS was
      anonymous as far as the gate was concerned, which also meant every push-protection bypass was
      logged against nobody. Using the admin exemption is written to the audit log at both doors:
      an exemption nobody can find afterwards is indistinguishable from a protection that was never
      on.
- [x] A page that writes the rules, so the endpoint is not the only door. The settings screen has
      claimed branch protection in its own description since it was written and had no section for
      it, so every rule on every instance still needed an API client. One form per rule and one
      blank one, posting to the endpoint the reference documents - what the page can express and
      what a client can express are the same set, and neither can drift ahead of the other.
- [x] Tests: force push to a protected branch is rejected, and a push that closes an issue does.
      Both against real git, including one that proves git runs the hooks at all - it says nothing
      when it skips a hook it cannot execute, so a hook that never runs and a hook that always
      allows are indistinguishable from outside.

## Push protection

Scanning for a leaked credential after the push has landed is a cleanup procedure, not a defense:
the secret is in the reflog, in every clone, and possibly in a mirror before anyone reads the alert.
Rejecting the push is the only version of this feature that prevents anything, and receive time is
the one moment where rejecting is still possible.

- [x] Scan the incoming pack for credential shapes before accepting it, in that order of certainty.
      The detectors are ordered by how sure they are because the failure that matters is the false
      positive: a miss costs one credential, and a wrong refusal on a test fixture costs the whole
      feature. The entropy heuristic is last and narrowest, and needs a variable name that says what
      the value is, a long value, real entropy, *and* that the value is not one of the placeholders
      every README contains. Entropy is worth measuring rather than assuming: English words run
      together score *above* a real base64 key, which is why the name carries most of the signal.
- [x] Reject with a message git prints legibly, naming the file, the line, and what it looks like -
      with the value redacted, because the finding reaches a terminal, the audit log and possibly a
      support thread, and a message that quotes the whole credential leaks it a second time to help
      with the first.
- [x] A bypass that requires a reason and is recorded in the audit log
      (`git push -o secret-scan=bypass -o reason="..."`). Push options are the channel, which means
      `receive.advertisePushOptions` has to be on or git never transmits them and the documented
      escape silently does nothing. Every refusal says what the override needs, because a refusal
      that does not is the one that turns into "just disable the scanner".
- [x] Patterns are configurable per instance, in `config/push-protection.ts`. A configured pattern
      is tried against a pathological input at load, and every actual configured match uses
      Stacks' OS-enforced regex deadline. A sample cannot certify a different input; an incomplete
      configured scan or unreadable detector configuration refuses the push instead of reporting
      it clean. Trusted built-in detectors keep ordinary RegExp matching.
- [x] Scan history on demand (`buddy git:scan`), reporting rather than rejecting. There is nothing
      left to refuse: the commits are in every clone and in the reflog. It says so, and says that
      rotating the credential is the step that ends the exposure - removing it from history
      afterwards is tidying up, and rewrites everybody's copy.
- [x] Tests: a known token shape is rejected, ten documented placeholders are not, and the bypass is
      logged. Two things this cost, both of which reported success while doing nothing:
      **the pushed objects are quarantined** - during pre-receive they are in a temporary directory
      that only the hook process can see, so the application cannot read a byte of the push without
      the hook forwarding `GIT_OBJECT_DIRECTORY`, and a scanner built without that finds nothing and
      looks like it works; and **the zero sha is forty hex characters**, so it passes a
      full-sha check and a created branch was scanned as the range `000…000..<new>`, which resolves
      to nothing - the exact case somebody pushing a new branch with a key is in.
- [x] A generated hook that does not parse refuses every push, and nothing inside it can catch that:
      a syntax error happens before its own `try` exists. Both scripts are parsed in a test.

## Browsing

- [x] `app/Actions/Browse/TreeAction.ts` - directory listing at a ref and path
- [x] `app/Actions/Browse/BlobAction.ts` - file contents, with binary detection and a size ceiling
- [x] `app/Actions/Browse/CommitsAction.ts` - history, optionally scoped to a path. Paged by sha
      rather than by offset: history is append-only at the tip, so a push while somebody is on page
      three shifts every commit down by one and an offset then repeats one and skips one
- [x] `app/Actions/Browse/CommitAction.ts` - a single commit with the files it changed. A merge is
      diffed against its first parent, because `diff-tree` on a merge with no options prints nothing
      and a page confidently reporting that a merge changed no files is worse than no page
- [x] `app/Actions/Browse/BranchesAction.ts`, `TagsAction.ts`
- [x] `app/Actions/Browse/BlameAction.ts`, capped at 5000 lines. The porcelain format states each
      commit once and then refers to it by sha, so the parser has to remember - reading each line
      independently leaves every line after the first with no author, which looks like a blank
      column rather than a bug
- [x] `app/Actions/Browse/CompareAction.ts` - two refs, the basis for opening a pull request.
      Diffed from the merge base, never from the base tip
- [x] `app/Actions/Git/RawFileAction.ts` and `ArchiveAction.ts` (zip and tar.gz via `git archive`),
      both streamed. Neither serves a repository's content as its own type: `index.html` returned as
      `text/html` from this origin runs script with this application's cookies, so everything is
      `text/plain` or `application/octet-stream` with `nosniff`, and every archive carries a
      directory prefix so it cannot unpack over whatever directory somebody is standing in
- [x] One place decides whether a read may proceed (`app/Actions/Browse/context.ts`), because there
      are ten of these endpoints and ten chances to forget the visibility check
- [x] Syntax highlighting server-side. The client does not download a highlighter.
- [x] Render README, and markdown files generally, at the tree view. The README goes under the
      listing, the way every forge does it, but only in a directory - inside a file the file is the
      subject. Rendering happens in the view rather than through `@markdown`: the directive runs
      before interpolation, so it would markdown-render the literal `{!! readme.text !!}` token and
      then drop the file's text into the page untouched, which for a mirrored repository means
      whatever HTML its README happens to contain

## Repository management

- [x] `app/Actions/Repo/CreateRepositoryAction.ts` - row and bare repository together, cleaning up
      the row if the disk operation fails
- [x] `app/Actions/Repo/UpdateSettingsAction.ts`, `DeleteRepositoryAction.ts`,
      `TransferRepositoryAction.ts`. No `ArchiveRepositoryAction`: archiving is a flag on the
      settings endpoint, because a rename and an archive share the rule that the row and the
      directory have to end up agreeing, and splitting them is how that gets implemented twice.
      The rules are pure in `app/Actions/Repo/settings.ts` and tested away from the database.
- [x] Archived means readable and frozen everywhere, not only for pushes. `authorizeRepository`
      refuses every ability except reading, settings, delete and transfer, stated as an allowlist
      in `app/Permissions.ts` so an ability added later is frozen by default
- [x] A transfer needs admin on the repository *and* the right to create in the destination, and
      drops the old owner's collaborator grants rather than carrying them into a structure the new
      owner did not choose
- [x] `app/Actions/Repo/ForkRepositoryAction.ts` using `git clone --bare --local`, recorded as a
      fork. `--local` hardlinks the object store, which is what makes forking a large repository
      cheap enough to be the normal way to contribute; the test asserts the link count rather than
      the claim
- [x] `app/Actions/Repo/StarAction.ts`, `WatchAction.ts`. Starring toggles because the page cannot
      know whether the star it drew has been pressed since; watching does not, because it has three
      answers and the middle one is the one people want
- [x] Unique indexes on `(owner_type, owner_id, name)` and on the person-plus-repository pairs, so
      the read-then-write checks in create, fork, rename and transfer have something behind them
- [x] **Cascade the repository foreign keys.** Fifteen tables hang off a repository and every
      constraint was `NO ACTION`, so a delete had to remove the children first, in the right order,
      in every place that deletes - and the place that misses one leaves rows nothing can reach.
      The database now removes them, which also covers the deletes the application never made: a
      manual `DELETE`, a restore, another service sharing the schema. Only the repository relation
      cascades; deleting a *user* deliberately does not take their issues, comments or reviews with
      them, because that is a history other people took part in. Three things had to change:
  - [x] **`bun-query-builder` added a second foreign key instead of replacing the first** (0.2.18).
        A column created inline with `REFERENCES` already carries a constraint the server named
        itself (`x_repository_id_fkey`), and `addForeignKey` added `x_repository_id_fk` beside it.
        A server enforces every constraint it holds, so the migration applied cleanly, the cascade
        was real, and deletes went on failing against the `NO ACTION` next to it - with nothing in
        the output saying so
  - [x] **A declared foreign key column lost its relation's `onDelete`** (0.2.21). Writing
        `repository_id` in `attributes` is the ordinary way to give it a validation rule, and it
        cost the relation its cascade silently: the same model with the same `belongsTo` cascaded
        or did not depending on whether its `_id` column happened to be written down twice
  - [x] **A `belongsTo` could not declare `onDelete` at all** (stacks 0.70.289). The field existed
        on `ForeignKeyConfig` for the explicit attribute-level form, and the generator emitted it
        only for the pivot table of a many-to-many - so the relation every one of these fifteen
        columns comes from had nowhere to say it. Now on `BaseRelation`, documented in
        `stacks-models`
  - [x] **No hand-written migration in the end.** One was needed at first, to drop the constraints
        this database was created with before the cascade was declared - and needing it was the
        signal that the *models* were wrong rather than the generator. `buddy migrate:regenerate`
        rebuilt the whole corpus from the models (107 files from 104 models, replacing 139), which
        put every constraint inline on its `CREATE TABLE` and left the repair nothing to do. There
        is no real data yet, so replaying from scratch cost nothing
  - [x] **Nine foreign keys existed only as attributes.** Two were found by the framework's own
        audit once the corpus came from the models (`issues.milestone_id`,
        `access_tokens.organization_id`); reading the emitted DDL for `_id` columns with no
        `REFERENCES` found seven more, all of them a role rather than an owner:
        `issues.closed_by_id`, `pull_requests.merged_by_id`, `pull_requests.stack_parent_id`,
        `review_threads.resolved_by_id`, `access_tokens.revoked_by_id`,
        `pull_request_reviewers.requested_by_id`, and `repositories.parent_id`. None had a
        constraint, so a row could point at a user, milestone or repository that no longer existed.
        All declared now with the action each actually wants: `cascade` where the row is
        meaningless without its parent, `set null` everywhere else - an issue outlives whoever
        closed it, a thread stays resolved when that account is gone, and **a fork detaches from a
        deleted upstream rather than going with it**, which is what `purge.ts` does by hand today.
        The rest of the bare `_id` columns are external identifiers (`provider_id`,
        `transaction_id`) or the `_id` half of a polymorphic pair, and correctly carry no constraint
  - [x] `tests/unit/migrations-from-models.test.ts` keeps it that way. It refuses a file the
        generator would not have named, refuses hand-written commentary in the corpus (explain it
        in the model, where it survives a regeneration), and checks every relation that declares an
        `onDelete` reaches a real constraint - a model that says the database will clean up while
        the database does nothing is worse than saying nothing at all
  - [x] Verified against the real database: fifteen constraints, all `CASCADE`, none duplicated,
        and a bare `DELETE FROM repositories` - no ordering, no purge, nothing the application
        knows about - takes its labels, topics, issues and stars with it. That statement failed
        before this change
  - [x] `app/Actions/Repo/purge.ts` and `dependents.ts` are **gone** - three hundred lines that read
        the foreign keys out of `information_schema`, sorted the tables so nothing was deleted
        before the rows pointing at it, and emptied them one by one. A second implementation of a
        rule the database holds, and the kind that goes wrong quietly when somebody adds a table and
        only one of the two learns about it. The delete is one statement now
  - [x] **Deleting it uncovered a real gap, which is why it was worth doing.** A polymorphic row
        cannot be reached by a foreign key: `issue_comments.commentable_id` is an issue on one row
        and a pull request on the next, so a constraint would name one table and reject the other.
        Before the schema came from the models, `commentable_id` carried `REFERENCES issues(id)` -
        wrong, since it would have rejected every comment on a pull request - and the old walk
        followed that wrong constraint to find these rows. Removing it was right; nothing replacing
        it was not, and deleting a repository left its comments, reactions and timeline entries
        behind. `app/Actions/Repo/polymorphic.ts` sweeps exactly those five tables, as an explicit
        list somebody can read rather than a graph that decides for itself. `audit_events` and
        `activities` are deliberately left: a log that disappears with its subject cannot tell you
        what happened to it
  - [x] **`deleteWhereIn` returned how many ids it was asked about, not how many rows it deleted**,
        while its own comment said "rows matched". The sweep's first run reported removing two
        reactions and two notification mutes when it had removed one and none. The counts go into
        the audit record, so that is a lie in the one place meant to say what happened. It counts
        `RETURNING` rows now - `execute()` hands back an empty array for a plain `DELETE` with no
        count on it to read
- [x] `app/Actions/Pull/MergePullRequestAction.ts` closed issues with
      `updateTable(...).where('id', 'in', ids)`, which the query builder renders as `in $1` - so
      merging a pull request had never closed anything it said it closed. Through `updateWhereIn`
      from `app/Actions/Support/rows.ts` now
- [x] `app/Jobs/RepositoryMaintenanceJob.ts` - `git gc` and repack, nightly at 03:30, plus the
      retention sweep above. Repositories are measured before being packed rather than run through
      `gc --auto`: git's own thresholds are tuned for a person's working copy, and a forge receives
      pushes under `transfer.unpackLimit` as loose objects, so it accumulates them far faster.
      Verified against a repository with 1205 loose objects: 4820 kB became one 2 kB pack
- [x] Initial commit options on create: README, .gitignore, license. Written with plumbing
      (`hash-object`, `mktree`, `commit-tree`, `update-ref`) rather than by checking out a worktree
      to make one commit. Off by default, which is the half that matters: a repository created to
      receive an existing history must be empty, or the first push is a non-fast-forward rejection
      against a commit nobody made
- [x] Ten licences, every text verbatim in `resources/licenses/*.txt`. The long ones - Apache-2.0,
      GPL-3.0, AGPL-3.0, LGPL-3.0, MPL-2.0 - were fetched from apache.org, gnu.org and mozilla.org
      rather than typed, which is the only honest way to have them. Files rather than string
      literals: a thirty-five thousand character constant in a source file is a constant nobody
      reviews. The year and the holder are filled into the slot each document marks for them and
      nowhere else, so the three that have no such slot are left exactly as published

## Views

- [x] `resources/views/[owner]/[repository]/index.stx` - tree and README, through `RepoBrowser`
- [x] The clone box on the repository page, built from the host the page arrived on rather than
      from configuration. The two disagree exactly when it matters - behind a proxy, on a second
      domain, on a port a developer picked, or on an instance whose operator never set `APP_URL` -
      and a clone URL that is right in production and wrong on the machine you are standing at is a
      clone URL nobody trusts. The rule is in `app/Actions/Repo/cloneUrl.ts`, so it is tested rather
      than written into a template
- [x] **Every page that says "not found" now answers 404.** The status was declared in the source
      with `definePageMeta({ status })`, read before anything runs, which is no use to a page that
      is only sometimes an error page: a repository, an issue or a settings page cannot know whether
      the thing exists until it has looked. Every one of them rendered "no such repository" under a
      200, which tells a crawler, a cache and an uptime check that the page is fine. `stx` gained
      `setResponseStatus()` (0.2.155) and the render cache now carries the status with the HTML, so
      a cached not-found page does not go back to 200 on its second request

      **And for a long time after that was written, none of them did.** Two things were wrong, and
      each hid the other. `@stacksjs/bun-router`'s file-based view path - the one `route.serve()`
      uses, which is to say the API server, the e2e suite and a production boot - built the same
      Response for every page: status 200, no headers of the page's own. And the ask went through
      `resources/functions/http.ts`, a module, which could never work: `setResponseStatus` is a
      *context binding*, and the host builds a server script's scope out of the keys it supplies, so
      the name is in scope inside the script and nowhere else. A module that imports nothing of the
      sort can guard it with `typeof` all day and get `undefined` every time.

      So twenty-eight call sites across twenty-five views were asking a function that did nothing to
      set a status the host would have discarded anyway. Fixed at both ends: bun-router 0.0.23 hands
      the script `setResponseStatus`, `notFound` and `setResponseHeader` and answers with what the
      page asked for, and the binding is now taken at the top of each script - `const setStatus =
      typeof setResponseStatus === 'function' ? setResponseStatus : () => {}` - where it exists. The
      profile page's e2e test carried `expect(status).toBe(200)` with a note saying the day the
      router carried it through, this would fail and somebody would tighten it; it reads `404` now
- [x] **Every page in the product had the wrong name, and most had no name at all.** The layout
      read `{{ title ?? 'ReviewOS' }}`, which wants a *variable* called title, while a page sets one
      with `@section('title', …)` - so the seven pages that declared a title were ignored, and the
      other fifty-four named an identifier that does not exist.

      Where it got worse is the part worth keeping. On a page carrying a component with a client
      script - `CloneUrlBox`, which is on every repository page - that interpolation is not
      evaluated at all, so **the template's own source went into the browser tab**: every
      repository, tree, blob and settings page was called `{{ title ?? 'ReviewOS' }}` in the tab, in
      a bookmark, and in anything that scraped a link preview. Found by chasing what looked like a
      render failure while building the windowed blob view, and reproduced down to the one
      component.

      `@yield('title', 'ReviewOS')`, the way the marketing layout already did it, and the repository
      surface names itself: `owner/repo`, `path · owner/repo`, `Branches · owner/repo`. The
      regression test asserts no *markup* in a document's head is left unevaluated, which fails for
      any expression that stops being evaluated rather than only for this one.
- [x] **A trailing slash 404'd on pages that plainly exist.** `/{owner}/{repository}/` looked for
      `{owner}/{repository}//index.stx` and matched no dynamic route either. Fixed in stx 0.2.155;
      it is the same page
- [x] `resources/views/[owner]/[repository]/tree/[ref]/[...path].stx` - a directory at a ref.

      Held by `tests/e2e/browse-tree.test.ts`, written against a repository with a file that exists
      only at the root and one that exists only inside a directory, because a page that renders the
      *wrong* directory looks exactly like a page that works.

      **One level deep is as far as it goes, and the reason is in the router rather than here.**
      `@stacksjs/router` matches a catch-all against exactly one segment - `route.get('/probe/{rest}*')`
      answers `/probe/a` and 404s `/probe/a/b`, with no view routing involved - so
      `/tree/main/app/nested` is unreachable. Written up with the reproduction in
      [phase 13](./13-mirroring.md), which is where it was first noticed and misattributed to stx's
      parameter binding. The API is unaffected: `TreeAction` takes `path` as a query parameter, so
      nothing routed carries the slashes.
- [x] **Every issue page was broken, and looked like a missing issue.** The server script referred
      to `ownerHandle` and declared `owner`, so it threw on its first line, stx fell back to static
      extraction, and every variable rendered undefined - which lands on the "no such issue" branch.
      Silent by design, and indistinguishable from an issue number nobody has used. One name for one
      thing is the fix; `STX_DEBUG=1` is how to see it
- [x] `.../tree/[...path].stx` and `.../commits/[ref]/index.stx` (a blob is the same route as a
      tree: the path either is a directory or it is not, which is one round trip rather than two)
- [x] **A branch with a slash in its name went to the wrong ref.** `/tree/{ref}/{path}` is ambiguous
      by construction: `fix/rounding/src` is a branch called `fix/rounding` holding `src`, or a
      branch called `fix` holding `rounding/src`, and nothing in the URL says which. Splitting on
      the first slash sent every `fix/`, `feat/` and `release/` branch - which is what branch names
      normally look like - to a ref that does not exist, git resolved nothing, and the page fell
      back to the default branch: the reader got other files under the name they clicked, with no
      error and no empty page. `splitRefAndPath` resolves it against the repository's actual refs,
      longest match first, and `joinRefAndPath` builds the links, so reading a URL and writing one
      cannot disagree
- [x] `.../commit/[sha].stx` - one commit, its message, its parents and the files it changed with
      counts. The file list only, no patch: a commit touching four hundred files would otherwise
      render the whole diff into one page, and the review screen is where a diff belongs. A merge
      says out loud that its numbers are against the first parent
- [x] `.../branches.stx` and `.../tags.stx`, each row carrying the commit on the end of it. The
      default branch is named rather than left to be inferred from the order, and tags are sorted by
      the date they point at - alphabetical order puts v10 between v1 and v2, on exactly the list
      people come to read
- [x] **Every browse view was passing the wrong path to git.** `repository.disk_path` is relative to
      `storage/repos`, so `git --git-dir annaroberts/checkout.git` resolved against the server's
      working directory, found nothing, and every loader returned its empty answer - the commit
      history, the file tree and the README all rendered "nothing here" on repositories that were
      full, with no error anywhere. `repositoryForView` now returns the absolute path, so a page
      never has to know the layout
- [x] `.../releases.stx` - newest version first, not newest publication, with the notes rendered and
      both the uploaded assets and the source archives (generated from the tag on demand, so they
      cannot drift from the tag they claim to be). A draft shows only to somebody who could have
      written it
- [x] `.../settings.stx` - name, description, default branch, visibility, topics, and a danger zone
      that says what each thing costs before somebody presses it. Reading the repository is not
      enough to see the page: somebody who cannot change anything gets the same answer a stranger
      gets, because a settings page that renders read-only is one people file bugs about
- [x] **Every form in the product was returning 403.** The CSRF middleware is double-submit and takes
      its value from an `x-csrf-token` header *or* a `_token` body field. A single-page app reads the
      cookie and echoes the header; this application deliberately runs no client-side JavaScript, so
      its forms could send neither - and opening an issue, commenting, creating a label, creating a
      milestone and merging a pull request all failed before reaching an action. `<CsrfField />` puts
      the token in the body, in one component rather than a line per form, because a form that
      forgets it is a button that silently does nothing
- [x] `resources/views/new.stx` - create a repository. The owner list is built from the same
      membership rule the endpoint enforces, because offering an owner the endpoint would refuse is
      handing somebody a 403 after they have filled in a form. The scaffold boxes start unticked and
      the page says why: a first commit here means the first push of an existing project is refused
      for not being a fast forward, against a commit nobody wrote, which reads as the forge being
      broken rather than as a choice made on this page
- [x] Components: `RepoHeader`, `FileTree`, `CodeView`, `CloneUrlBox`, `BranchPicker`,
      `CommitList`, `MarkdownContent`. Each one takes rows that are already decided - a name, a
      link, one piece of text - shaped by `app/Actions/Browse/rows.ts` where a test can reach them.
      A component with no `<script>` block cannot import anything and one with a script can, which
      is exactly what makes building links inside a template tempting; the link rule has already
      been wrong once, and it was wrong in a way no test could have caught while it lived in the
      markup. `RepoBrowser` is 203 lines rather than 352, and the four ways a file is not shown -
      missing, binary, too large, markdown - are one decision in the view rather than four branches
      in the template

## Later in this phase

- [x] SSH transport, through **[ts-ssh](https://github.com/stacksjs/ts-ssh)**. `./buddy git:ssh`
      serves `git clone`, `git fetch` and `git push` over a key, on port 2222 by default because
      binding 22 needs root and a forge that asks to be run as root gets run as root. The host key
      is created on first start and never regenerated: one that changes between restarts makes
      every client that ever connected print the warning about a changed fingerprint, which is the
      warning that is supposed to mean something.

      What is in `app/Actions/Git/ssh.ts` is only what a protocol library must not decide for a
      forge - which key is whose (`ssh_keys`, by fingerprint), what a command string means, and
      whether it is allowed (`mayUseService`, the same function the HTTP routes ask, because a
      second opinion about permissions is two answers waiting to disagree). Everything below that
      is the package: the handshake in order, curve25519, AES-GCM and AES-CTR with
      encrypt-then-MAC, channels and their windows, and strict key exchange, which closes Terrapin.

      Rekeying matters more here than it looks. RFC 4253 asks for new keys after an hour or a
      gigabyte, which a clone of any large repository passes, and OpenSSH renegotiates on its own
      schedule whether or not a server is ready - one that is not leaves the client stuck at
      `rekeying in progress` and unable to send another byte. A clone survives that by accident
      because the client is only receiving; **a push does not**, which is the transport this forge
      cares about most. It is implemented and tested against the real client now

      Two things the wiring had to get right and one it had to fix. The command parser is not a
      shell - no expansion, no globbing, and nothing but the two services, because somebody with a
      valid key sends that string. `--stateless-rpc` is the HTTP framing and must not be passed
      here, or the client hangs waiting for a round nobody will send. And a push over SSH now
      carries the pusher into the hooks through `REVIEWOS_ACTOR_ID`: over HTTPS that comes from the
      Authorization header, and without it a bypass over SSH was recorded against nobody, which is
      the one thing the audit trail exists to prevent

      `tests/e2e/git-ssh.test.ts` runs the real git and ssh clients at it: the clone names the file
      it expects, because a transport that serves the wrong repository looks perfect from the
      client's side. A stranger's registered key can read the public repository and cannot push to
      it, cannot see the private one, and an unregistered key cannot connect at all
  - [x] And that suite now runs with `ssh -F /dev/null`. It already isolated the agent and the
        known-hosts file, with a comment saying why, but still read `~/.ssh/config` - so all eleven
        tests failed on one machine with "Bad configuration option: usekeychain" before the client
        had opened a connection. `UseKeychain` is an Apple extension, the ssh on that PATH is not
        Apple's, and an unknown option is fatal rather than ignored. CI stayed green throughout,
        because CI has no such file, which is the worst version of this: a suite that passes or
        fails on a developer's dotfiles teaches people to disregard it. Everything the client needs
        is already passed explicitly, so the config file could only ever add somebody's opinions.
        The options live in one `sshOptions` helper now, because they were written out twice and
        the first fix reached only one of them: `refuses a shell` spawns ssh directly rather than
        through git, so it was still failing on the config after the other ten were green
- [x] Git LFS, through **[ts-git-lfs](https://github.com/stacksjs/ts-git-lfs)** - a package of its own,
      because pointer files and the batch API are a specification anybody implementing LFS needs and
      not something a forge should own. What is wired here is the three things it will not decide
      for a host: where objects live (`storage/lfs/{owner}/{name}`, beside the bare repository and
      never inside it, so an LFS object never appears in `git count-objects` and makes the size
      accounting wrong), who may read and write (`mayUseService`, the same function the wire
      protocol asks - a second opinion about permissions is a bug waiting for the two to disagree),
      and where locks live (`repository_lfs_locks`, because a lock a deploy forgets is a lock
      somebody was relying on)
  - [x] **A real `git lfs` client found a bug eight passing tests did not.** An anonymous client is
        refused with **401 and a challenge**, not 403. `git lfs` tries anonymously first - it cannot
        know whether a public repository needs a credential to push to - and it treats 403 as final,
        so the push failed with "you may not write to this repository" while the client was holding
        a perfectly good token. Every test sent credentials, so every test passed
  - [x] The client cases are behind `REVIEWOS_LFS_CLIENT_TESTS=1`. Spawning a Go binary is what has
        to be survivable rather than what is being tested, and on a host whose swap is exhausted the
        kernel kills the process group rather than the allocation
- [x] Commit signature verification against registered GPG keys, on the commit page.
      `app/Actions/Git/signature.ts` reads the signature off a commit object and decides
      which registered keys could have made it; `verify.ts` builds a throwaway keyring from those
      keys and asks **git** to verify, rather than running gpg itself - the same rule as the rest of
      this phase, and it also avoids owning the payload reconstruction, which is the one computation
      here where being slightly wrong accuses somebody of forging a commit they wrote.
      Two rules it will not bend on, both tested: a good signature by a key nobody registered is not
      verified, and a good signature by a key that does not claim the commit's author address is not
      verified either - anybody can sign a commit claiming to be somebody else.
      `gnupg.org` is a declared pantry dependency, beside `git`, for the same reason: the binary
      does the cryptography rather than a reimplementation of OpenPGP in TypeScript.
      **There is a gpg, and the gpg-dependent tests pass against it.** `REVIEWOS_GPG_TESTS=1 bun
      test tests/e2e/git-signature.test.ts` is 8 passing, the good-signature-by-a-registered-key
      case among them, so `verify.ts` is proven against a real gpg rather than only in a shell.
      This has now been wrong twice, and both wrong answers cost more than the thing they described.
      First the blocker was recorded as memory pressure - gpg allocates locked, unswappable secure
      memory, and on a machine whose swap is exhausted the kernel kills the whole process group
      rather than the allocation. That did happen, but it is not why this was stuck.
      Then it was recorded as `pantry install gnupg.org` reporting twenty-eight packages installed
      and placing none of them. That was also wrong, and in the more expensive direction: it blamed
      a tool that was working. gnupg.org installed correctly every time. A project install goes to
      `<project>/pantry/`, not to the pantry root - `pantry/gnupg.org/v2.4.8/bin/gpg`, symlinked
      into `pantry/.bin/gpg`, which runs and reports 2.4.8. Searching `~/.local/share/pantry`,
      `~/.pkgx`, `~/.pantry` and `~/Library` was searching everywhere except where it is.
      What made the install look silent was two separate reporting bugs in pantry, both since fixed
      upstream (`fix(list)`, `fix(install)`):
      `pantry list` read `data_dir/packages`, a directory that has never existed - installs go to
      `data_dir/global/packages` - and it never looked at project installs at all, so it answered
      "0 package(s) installed" on a machine with a full store. And every `pantry install` appended
      a duplicate key to `deps.yaml` rather than re-pinning the existing one, which is where this
      file's four `gnupg.org: ^2.4.8` lines came from.
      `which gpg` finding nothing was neither of those: the pantry shell hook puts
      `<project>/pantry/.bin` on `PATH` on `cd`, so a shell already sitting in the project when the
      install ran never picked it up. After a `cd` into the project, `which gpg` resolves.
      The gate stays. `REVIEWOS_GPG_TESTS=1` was written for the kernel-kill risk, not for the
      absence of a binary, and that reason is untouched by having one: a process killed by the OOM
      killer takes the whole run down and reports nothing, and it cannot be probed for from inside
      the process it would kill. Opting in is a judgement about the host, which CI should make
  - [x] Wired up. `app/Actions/Git/signatures.ts` is the database half - the keys come out of
        `gpg_keys`, the signer is resolved to a person - and `signatureBadge` in
        `app/Actions/Browse/rows.ts` decides what a reader is told, because that is a judgement
        rather than a formatting step. **Unverified and invalid are different claims and only one
        of them accuses somebody**: a key nobody registered may be perfectly good, so it reads as
        "we do not know" rather than "we know this is wrong". An unsigned commit gets no badge at
        all - most commits are unsigned, and a mark on nearly every row is a mark people learn to
        ignore, which is the same mark that has to mean something on the day a signature is bad
  - [x] On the commit page and not on the history. One commit is one gpg process, which is fine for
        a page and is not fine for a list of thirty. The list wants the answer stored rather than
        recomputed, and storing it wants a `commits` table that does not exist yet - so a slow list
        was the alternative, and nobody waits four seconds to read a subject line
  - [x] **Found the last thing standing between the tests passing and the feature working.** `git`
        finds `gpg` on `PATH`, and pantry's shell hook only puts `<project>/pantry/.bin` there when
        a shell `cd`s into the project. A server process has not been anywhere: a systemd unit, a
        Docker `CMD`, a `bun test` run all start without it. So every signature on a correctly
        configured instance would read "this server could not check the signature", with the binary
        installed, declared, and sitting on disk. `gitEnvironment` in `app/Actions/Git/git.ts` puts
        it back for every git child. **Appended rather than prepended**, which is a deliberate
        retreat: putting it first makes the project's git win over the host's, which sounds tidier
        and broke three wire-protocol tests. Appending fills a gap rather than taking a decision
        away
  - [x] `tests/unit/git-environment.test.ts` pins the order, because "the host's PATH comes first"
        is exactly the kind of thing somebody tidies back
      explicitly rather than inherit

## Browsing

- [x] `resources/components/RepoBrowser.stx`: tree, file and README in one component, so the root
      route and the deep-path route cannot drift apart
- [x] `/{owner}/{repository}/tree/{ref}` renders the root listing. The route was `[ref]/[...path]`
      and a single dynamic segment matches exactly one segment, so a bare ref was not a route at
      all and answered 404 - which is the URL the branch list, the tag list, the release list and
      the markdown link rewriter all build, so every branch name on `/branches` linked to a page
      that did not exist. `tree/[ref].stx` sits beside the deep route and hands the ref to
      `RepoBrowser` with no path.
- [x] And the reason it is two routes rather than the one catch-all `commits/[...ref].stx` uses,
      since this route's own comments assumed it was a catch-all. A catch-all does work: the router
      matches a single segment with one, and `RepoBrowser` rejoins whatever it is handed and
      re-splits it against the real ref list, so where the URL was divided never mattered to it.
      What it costs is the page's name. With the ref and the path in one segment the view cannot
      tell them apart, and `tests/e2e/browse-tree.test.ts` asserts a file page is called
      `app · owner/repo` rather than `main/app · owner/repo`; recovering the split in the view
      would mean resolving the repository and shelling out to git a second time per request, for a
      tab label. The catch-all was written and the suite caught it, which is the test doing exactly
      what it was written for.
- [x] `resources/functions/browse.ts`: ls-tree parsing, sorting, breadcrumbs, README detection,
      sizes - all pure and tested away from git
- [x] `app/Actions/Browse/load.ts`: `listTree`, `readBlob`, `lastCommit`, `branchNames`
- [x] Binary and oversized files are declined rather than streamed into the page
- [x] 30 unit tests, including a filename containing a newline, which is legal and is why the
      listing is NUL-delimited rather than line-delimited
- [x] Branch picker, a plain `<details>` so it works before any JavaScript runs
- [x] Syntax highlighting in the file view, server-side, sharing one token palette with the diff
      via the layout so the two cannot disagree about what a keyword looks like
- [x] File view verified in a browser: `config/app.ts` renders 33 numbered lines with keyword,
      string and comment tokens
- [x] Tag picker alongside branches, newest first and capped at 30
- [x] Commit history view

- [x] Commit history at `/owner/repo/commits/ref`
- [x] `tagNames` and `commitHistory` loaders, NUL-delimited for the same reason the tree listing is
- [x] Tag picker in the ref menu, and browsing at a tag verified

### Catch-all routing, resolved

Deep paths now work: `/stacks/stacks/tree/main/storage/framework` renders that directory, and
`/stacks/stacks/tree/v0.70.230/app` browses at a tag.

It took four fixes, because stx compiled routes in four separate places and each got catch-alls
wrong differently:

1. `stx-router` collected parameter names in the order its three replace-sweeps ran, while capture
   groups end up in pattern order, so any pattern mixing a catch-all with ordinary segments bound
   every value to the wrong name
2. the dev server built names straight from the brackets, keeping the dots (`params['...path']`
   rather than `params.path`) and compiling the segment to `([^/]+)`, which cannot span a separator
3. the production server captured `:name` greedily, taking `path*` including the asterisk
4. SSR matched `\w+`, and an asterisk is not a word character, so a catch-all route did not exist
   there at all

Three now share `stx-router`'s compiler, which was already correct; the fourth keeps its own because
it emits several alternates per file, but no longer disagrees about what a catch-all means. Released
as stx 0.2.151.

The app also carried eight copies of stx-router at three versions, which is why patching one never
took effect. `overrides` pins a single version.
- [x] The repository page says what the repository *is*, not only what is in it

  Everything in the About panel already existed and none of it was on a page.
  Topics have had their own table since phase 6 and are imported from every
  GitHub mirror, and nothing anywhere linked to `/explore?topic=…` - so the
  query that justifies topics being a table rather than a string was unreachable
  from the one screen that showed them. Languages are measured by
  `MeasureLanguagesJob` and were read only by the explore screen. Releases have
  a table, a page and a tested rule for which one is latest. The licence, code
  of conduct, contributing guide and security policy are files in the tree the
  browse screen has already listed by the time it draws anything.

  So the panel is mostly a matter of putting what is known where somebody is
  looking. The two decisions in it that are rules rather than markup are in
  `app/Actions/Repo/about.ts` and tested: which spellings of each health file
  count (including the `.github/` copies, with the root winning), and which
  licence a `LICENSE` file is - matched on the distinctive line each one leads
  with, and **null rather than a guess**, because somebody deciding whether they
  can ship this reads that word and believes it.

  Root only. It describes the repository, and a reader three directories down is
  looking at a directory.

  Deliberately not in it: a homepage link, which needs a column nothing has yet
  and which the mirror metadata sync would then want to import; and a
  contributors list, which means `git shortlog` over the whole history on every
  page load - GitHub precomputes that for a reason.

- [x] The last-commit bar goes somewhere, and so does the history

  It drew a sha, a subject and an author, and none of the three was a link - so
  the commit it named and the history behind it were each one hop away and
  neither was reachable from the screen that named them.

  The commit list route became a catch-all in the process, for the reason
  `/tree/` is one: `fix/rounding` is a branch, and a route taking one segment
  answered 404 for every repository whose branches have slashes in them. The
  rest of the URL after the ref is a path, so `commits/main/src/parser.ts` is the
  history of one file.

- [x] Somebody can star a repository, and choose what they hear about it

  `stars` and `watches` have had a table, a model, an endpoint and a unique index
  since phase 1, and no control anywhere in the interface. The only way to star a
  repository on this forge was to post to the API by hand, and `stars_count` was
  a column the seeder filled and nothing else ever moved.

  Both are forms, because these pages run no client-side JavaScript - so both
  endpoints answer a browser with a redirect back to the page and a script with
  the JSON they always sent, and `/repos/watches` gained POST because HTML cannot
  send PUT. Drawn on all twelve screens that share `RepoHeader`: a star button
  that appears on one tab and vanishes on the next teaches a reader that the
  repository changed between two views of itself.

  Writing the test found a second bug. `WatchAction` has always documented an
  empty or `none` subscription as "stop watching" - a state deliberately distinct
  from `ignore` - while its validation rule listed only the three stored values,
  so the one way to clear a watch was refused with a 422 naming a value the
  endpoint's own documentation tells you to send.
- [x] A homepage on a repository, and a contributors list that does not cost a history walk

  The two things the About panel was written without, and each was deferred for
  a different reason - one needed a column, and one needed to not be computed on
  read.

  **The homepage** is a column, a settings field, and an import: GitHub has the
  field and `MirrorMetadataSyncJob` now carries it across, so a mirrored
  repository arrives with it filled in. The one interesting part is that it is a
  security decision rather than a text field. It becomes an `href` on a public
  page, so `usableHomepage` allows `http` and `https` and nothing else - an
  allowlist, because a denylist has to be right about every scheme a browser has
  ever supported and only has to be wrong once - and the check runs where the
  value is *set* rather than where it is rendered, since the render happens in
  several places and the one somebody forgets is the one that ships. The mirror
  import goes through the same function, so a mirror cannot be a way past a rule
  the form enforces. A bare `stacksjs.com` is completed to `https://`; something
  with no dot in it is refused, so a typo does not become a link to a path on
  this site.

  **The contributors list** is measured and stored, following
  `repository_languages` exactly: a table, a job on the `search` queue, and a
  dispatch from the push hook. `git shortlog -sne --no-merges` rather than
  counting a log in TypeScript, because git groups in C and prints one line per
  *person* - so the output is bounded by the number of contributors rather than
  by the number of commits. Merges are excluded, or the list becomes a list of
  who has merge rights rather than of who wrote the code.

  A contributor **is an email address**. Git's author is a name and an address
  chosen by whoever ran the commit, with no connection to an account here, and
  on a mirror almost nobody has one - so a local account is attached only on an
  exact address match, the rest are named without a link, and somebody with
  three addresses appears three times. Every cleverer rule guesses that two
  strangers are one person, and that guess credits somebody's work to somebody
  else. The address itself is never rendered: it is the key the table is grouped
  by, and a public page is a different audience from somebody who has cloned the
  repository and can read `git log`.

  Contributor publication now locks the repository row and replaces its counts
  in one transaction. Twelve overlapping measurements pass against both
  supported production databases without unique-index collisions; a reader
  keeps the previous complete result until the replacement commits.

  Three bugs fell out of building it.

  `MirrorSyncJob` never queued either measure - only `ProcessPushJob` did, and a
  mirror does not go through it. **No mirrored repository has ever had a language
  breakdown or a contributor list**, which on an instance like this one is most
  of them.

  `findRepositoryByPath` projects an explicit column list, so `homepage` read as
  `undefined` on every page until it was added to it - the same failure mode the
  merge settings had, and the comment there now has company.

  And `featured.ts` called `innerJoin` with three arguments where the query
  builder needs four. It throws at execution, the catch around it swallowed it,
  and **no repository on the explore or featured lists has ever shown a
  language**. The catch was there for an instance that had never run the
  measure; it hid a bug in the query instead.

- [x] And a fourth, found a month later: with all three of those fixed, a seeded instance still
      showed no language anywhere, because `repository_languages` was empty. Both measures are
      derived rather than written at creation, and `ProcessPushJob` is what triggers them - the
      seeders build their bare repositories by calling `initBare` and `createCommit` directly, so no
      push ever happens and nothing ever measures them. So the symptom the query fix was meant to
      cure was unchanged, and the next person to look would have gone hunting for a second query
      bug. `database/seeders/RepositoryMeasures.ts` runs the two job handlers inline over the trees
      the other seeders just built, which is what `buddy repo:measure` already does for an instance
      whose repositories predate the measures. Nine repositories, eighteen language rows, and a
      breakdown that cannot disagree with the tree because it is read from it: 99% TypeScript where
      a repository has generated sources, 64% Markdown where its only file is a three-line
      `greet.ts` next to the README.
- [x] Which turned up a latent fault in the jobs themselves. `MeasureLanguagesJob` and
      `MeasureContributorsJob` used a bare `db` global rather than importing it, and the global is
      set on some bootstraps and not others: both worked under `buddy seed` and `buddy repo:measure`
      and threw `db is not defined` under `migrate:fresh --seed`, which is the command the seeders
      exist to serve. They import it now, as the eight jobs that already did do.
- [x] And so do the other five. `DeliverWebhookJob`, `MirrorMetadataSyncJob`, `MirrorSyncJob`,
      `SendNotificationJob` and `WarnExpiringTokensJob` each read the ambient global too, and each
      was the same failure waiting for the first caller whose bootstrap does not install it. All
      fifteen jobs now import `db` from `@stacksjs/database`, so none of them depends on which
      command happened to load it.

      Worth stating why this could not be found by reading or by checking:
      `storage/framework/types/server-auto-imports.d.ts` declares `db` as a server global, so
      `bun run typecheck` passes on the bare spelling and a reviewer has no reason to object. The
      compiler endorses the version that breaks. Filed upstream as stacksjs/stacks#2952, where the
      ask is either to install the globals on every path that runs app code or to stop declaring
      what is not always there - the second of which would have turned these seven latent runtime
      failures into seven type errors.

## Audit, December 2026

- [x] **Cancelling or timing out git left its children running.** Only the leader was signalled,
  so `index-pack`, `upload-pack` helpers and SSH sessions outlived the request and its concurrency
  slot. Git runs in its own process group and the whole group is killed (`killGitTree`).
- [x] **The malware scan read every new blob into memory unbounded**, and a failure to list them
  passed as a clean scan. It sizes blobs first, reads only what fits the budget, and reports a
  failure as incomplete. Both scans now say when they stopped at the commit limit, so a pattern
  scan refuses a push it could not finish.
- [x] **A web edit could write into `.git` or a path with control characters**, and staging went
  through a newline-delimited index that a crafted name could break. Paths are checked per segment
  and staged with `-z`.
- [x] **Renaming the default branch to an unsafe or missing name half-succeeded**, and a failed
  rename after the directory moved left the repository unreachable. Names are checked, the branch
  must exist, and every later failure moves the directory back.
- [x] **Archives were cached by owner and name**, so a repository created under a deleted one's
  name served its archives. Keys include the repository id.
- [x] **LFS objects stayed under the old path when a repository was renamed or transferred**, and
  a new repository under a deleted name inherited them. They move with it, and deletion moves them
  aside.
- [x] **Code search misread paths and lines containing `:`**, and the language filter missed files
  directly under the search base. Output is NUL-separated, and the pathspec matches the base.
- [x] **Commit paging drifted when the branch moved**, repeating or skipping commits. The cursor
  pins the tip it started from.
- [x] **Blame on a large file fell back to blaming all of it** when the capped range overran.
- [x] **A saturated or timed-out git read answered 404.** Browse, raw and archive answer 503 with
  `Retry-After`.
- [x] **Compare loaded the full file list it never showed**, and commit detail ran two git passes
  where one serves. One `--raw --numstat` pass, one `cat-file --batch`.
- [x] **A client hanging up mid-push could crash the pump** on a broken pipe.
- [x] **Git read the server user's global config**, including `textconv` drivers. It reads none.
- [x] **A root commit showed no diff, and merge commits showed no files.**
- [x] **A failed repository create left its directory behind**, blocking the name, and could
  remove one it did not create.

## Second audit

Fixes from the second whole-codebase audit, each with a test that failed before it.

- [x] Pages answer `/_pages/{owner}/...` only on that owner's own subdomain, never on the forge origin
- [x] A private Pages site is readable by the people who can read its repository, and never cached publicly
- [x] Raw and media bytes from a private repository are cached `private`, not `public`
- [x] Changing visibility and managing deploy keys need admin, and the settings page offers them only to admins
- [x] Settings, releases, Pages, secrets and webhooks are frozen on an archived repository, except unarchiving
- [x] Release drafts are listed only for people who can manage releases
- [x] Disk paths come from the stored owner and repository names, never the URL's spelling; a case-only rename is not a clash
- [x] Release asset files are deleted with their release or repository
- [x] The file view cuts very long lines and bounds a window at 1 MiB
- [x] A GPG key verifies only the addresses its account has verified
- [x] A plugin policy whose allowlists share nothing refuses everything, and a failed policy read refuses rather than allows
- [x] Custom Pages domains cannot claim the forge's own host or the Pages domain
- [x] Pages can be enabled and published on MySQL: timestamps go through `dbTimestamp()`
- [x] Changing a user or organization handle moves its repositories and LFS objects on disk, all or none, rather than leaving every repository unreachable
- [x] Every way a repository arrives on disk points it at the shared hooks, through one helper (`app/Actions/Git/sharedHooks.ts`): imports, `buddy mirror:add`, profile pages and repositories a node rebuilds from the blob store ran no protection, no secret scan and no post-receive until the next deploy
- [x] A fork carries its parent's LFS objects, copied into its own prefix, so the pointers it inherits no longer answer 404
- [x] A deleted repository's blobs leave with it: retired LFS objects (`lfs-deleted/`) are swept on the repository retention window, and the pack cache, archive cache, write-ahead log and checkpoints under its id are removed when its retired directory is, from an id the delete writes beside the retired repository
- [x] The push gate reads every ref name git accepts (`check-ref-format` rules, so `fix+aws`, `@`, `#` and non-ASCII names) and refuses a push with a line it cannot read, or for a repository it cannot bind. An unreadable line used to be dropped, so `refs/heads/fix+aws` was judged as touching nothing and skipped branch rules, both scans, the mirror refusal and the log
- [x] The pre-receive hook fails closed: an unreachable gate, a timeout, a 404 from a gate with no `GIT_HOOK_SECRET`, or an answer that is not an explicit yes refuses the push with a line saying which. The gate's checks run inside a 40 second budget below the hook's 60 second wait, so a slow scan refuses with its reason rather than timing the hook out
- [x] A scan that could not finish refuses rather than passing as clean: the secret scan when git fails or no slot is free, and the malware scan's incomplete result (a warning under the `warn` policy)
- [x] A direct push cannot land on a branch whose rule requires approvals or checks (only the merge, which writes the ref itself, can), except the first push into an empty repository; `enforce_admins` still decides whether an admin is bound
- [x] `require_linear_history` is enforced at push as well as at merge: a pushed range carrying a merge commit is refused
- [x] A fast-forward to a branch that forbids force pushes lands: the ancestry check runs inside git's quarantine, where the pushed commit is. It ran outside it, `merge-base` failed on a commit it could not see, and every fast-forward was refused as a force push. A check git cannot answer now refuses with that reason
- [x] A writable deploy key cannot push into an archived repository
- [x] A member withheld their organization role for want of a second factor carries no team seats into a push restriction
- [x] A blank `GIT_HOOK_SECRET` is derived from `APP_KEY` on every instance, as managed deployments already did, and handed to the hooks through git's environment, so failing closed refuses pushes only where there is no secret at all
- [x] The commit history and the run list are paged, with newer and older links; they stopped at fifty with no way past
- [x] Release asset and source archive links are built with `URLSearchParams`, so a tag like `v1.2.0+build.5` or an asset called `app & tools.zip` downloads, and a draft offers no download links that the endpoint would refuse
- [x] An organization's page lists the private and internal repositories the reader may read, through the same batched check search uses, and a profile's contribution counts re-check each repository's current visibility as the feed does
- [x] `buddy import:git` and `buddy seed:demo` connect the repositories they create to the shared hooks too; the restore commands write recovery copies outside the live store and are left alone
