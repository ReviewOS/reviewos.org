/**
 * What a push is, as data.
 *
 * git hands a `post-receive` hook one line per ref on stdin:
 *
 *     <old-sha> <new-sha> <refname>
 *
 * and that is the whole vocabulary. Everything the application wants to know -
 * which branch moved, whether it was created or deleted, whether the default
 * branch is now somewhere else - is derived from those three fields, so the
 * deriving is here, pure, and the job below it does database work against
 * answers it did not have to work out itself.
 *
 * Nothing in this file runs git. Whether a push was a *force* push is the one
 * question that cannot be answered from the line alone - it needs to know
 * whether the old commit is still reachable from the new one - so it is asked
 * of git in `ProcessPushJob` and passed back in.
 */

/** git's "this ref does not exist" sha, on both sides of a create and a delete. */
export const ZERO_SHA = '0'.repeat(40)

export type RefKind = 'branch' | 'tag' | 'other'
export type RefChange = 'created' | 'deleted' | 'updated'

export interface RefUpdate {
  before: string
  after: string
  ref: string
  kind: RefKind
  change: RefChange
  /** The branch or tag name, without its `refs/heads/` or `refs/tags/` prefix. */
  name: string
}

/**
 * Whether a string is a sha git would have written.
 *
 * The hook's input arrives over HTTP from a process this application started,
 * which is not the same as arriving from a process it can vouch for: the hook
 * posts to a URL, and a URL can be posted to by anything that learns the
 * secret. So the shape is checked rather than assumed, and a line that does not
 * look like git wrote it is dropped rather than turned into a repository
 * update.
 */
function isSha(value: string): boolean {
  return /^[0-9a-f]{40}$/.test(value)
}

/**
 * Whether git itself would accept this as a full ref name.
 *
 * `git check-ref-format`, rule for rule, rather than a narrower allow-list. A
 * narrower list is not stricter in the direction that matters: git accepted
 * `refs/heads/fix+aws`, the gate could not read the line, and a line the gate
 * cannot read was simply dropped - so the push was judged as if it touched
 * nothing, and branch rules, scans and the log all waved it through. What a
 * parser cannot read now refuses the push (`parseRefLines`), which only works
 * if the parser reads everything git can write.
 *
 * Safe to hand back to git: every call site passes arguments as an array, and
 * a full ref starts with `refs/`, so it can never be read as an option.
 */
export function isValidRefName(ref: string): boolean {
  // receive-pack refuses anything outside `refs/` before a hook sees it, so a
  // line naming one did not come from git.
  if (!ref.startsWith('refs/'))
    return false

  // No limit in git beyond the filesystem's; this bounds what one line of a
  // request can make the application hold, and is far past any real name.
  if (ref.length > 4096)
    return false

  if (ref === '@' || ref.endsWith('/') || ref.endsWith('.') || ref.includes('//'))
    return false

  if (ref.includes('..') || ref.includes('@{'))
    return false

  for (const character of ref) {
    const code = character.codePointAt(0)!
    if (code < 0x20 || code === 0x7F)
      return false

    if (' ~^:?*[\\'.includes(character))
      return false
  }

  for (const component of ref.split('/')) {
    if (component.length === 0 || component.startsWith('.') || component.endsWith('.lock'))
      return false
  }

  return true
}

function kindOf(ref: string): RefKind {
  if (ref.startsWith('refs/heads/'))
    return 'branch'

  if (ref.startsWith('refs/tags/'))
    return 'tag'

  return 'other'
}

function nameOf(ref: string, kind: RefKind): string {
  if (kind === 'branch')
    return ref.slice('refs/heads/'.length)

  if (kind === 'tag')
    return ref.slice('refs/tags/'.length)

  return ref
}

/**
 * One line into an update, or null when the line is not one.
 *
 * Split on the single spaces git writes rather than on any whitespace: a ref
 * name may hold characters JavaScript counts as whitespace (a no-break space
 * is legal in a branch name), and splitting on those turned a valid line into
 * four fields and then into nothing.
 *
 * A push that both creates and deletes a ref is not expressible - git would
 * have sent two lines - so the zero sha on both sides is nonsense and is
 * dropped rather than being given a meaning.
 */
export function parseRefUpdate(line: string): RefUpdate | null {
  const trimmed = line.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '')
  const first = trimmed.indexOf(' ')
  const second = first === -1 ? -1 : trimmed.indexOf(' ', first + 1)
  if (first === -1 || second === -1)
    return null

  const before = trimmed.slice(0, first)
  const after = trimmed.slice(first + 1, second)
  const ref = trimmed.slice(second + 1)

  if (!isSha(before) || !isSha(after) || !isValidRefName(ref))
    return null

  if (before === ZERO_SHA && after === ZERO_SHA)
    return null

  const kind = kindOf(ref)

  return {
    before,
    after,
    ref,
    kind,
    change: before === ZERO_SHA ? 'created' : (after === ZERO_SHA ? 'deleted' : 'updated'),
    name: nameOf(ref, kind),
  }
}

/**
 * Every update in a hook's stdin, in the order git sent them.
 *
 * Lenient: a line it cannot read is dropped. Right for the post-receive report,
 * where the push has already landed and the rest of the lines are still worth
 * recording - and wrong for anything deciding whether a push may land, which
 * reads through `parseRefLines` instead.
 */
export function parseRefUpdates(input: string): RefUpdate[] {
  return parseRefLines(input).updates
}

/**
 * Every update, and every non-empty line that was not one.
 *
 * The gate refuses a push with anything in `unreadable`. A line it cannot read
 * is a ref it cannot judge, and the old shape - drop it, judge the rest -
 * meant a push whose only line was unreadable was judged as touching nothing
 * and allowed past every rule.
 */
export function parseRefLines(input: string): { updates: RefUpdate[], unreadable: string[] } {
  const updates: RefUpdate[] = []
  const unreadable: string[] = []

  for (const line of input.split('\n')) {
    if (line.replace(/[\t\r ]+/g, '').length === 0)
      continue

    const update = parseRefUpdate(line)
    if (update)
      updates.push(update)
    else
      unreadable.push(line)
  }

  return { updates, unreadable }
}

/** The branches a push touched, which is what most of the work is about. */
export function branchUpdates(updates: readonly RefUpdate[]): RefUpdate[] {
  return updates.filter(update => update.kind === 'branch')
}

/**
 * The range to ask git for the new commits in.
 *
 * `before..after` for an ordinary push. A newly created branch has no `before`,
 * and asking for every commit reachable from it would walk the whole history on
 * the first push of a fork - so the caller is told to exclude what is already
 * reachable from the other refs instead, which is what `--not --all` does.
 *
 * A deletion introduces no commits and has no range at all.
 */
export function commitRange(update: RefUpdate): { from: string | null, to: string } | null {
  if (update.change === 'deleted')
    return null

  return { from: update.change === 'created' ? null : update.before, to: update.after }
}

/**
 * Whether this push moved the repository's default branch.
 *
 * Answered by name rather than by asking git what HEAD points at: the row is
 * what the rest of the application reads, and the question being asked is
 * whether that row is now stale.
 */
export function movesDefaultBranch(updates: readonly RefUpdate[], defaultBranch: string): boolean {
  return branchUpdates(updates).some(update => update.name === defaultBranch && update.change !== 'deleted')
}

/**
 * The default branch a repository should now have, or null to leave it alone.
 *
 * Only relevant on the first push into an empty repository, where the row says
 * `main` and the pusher pushed `master`. Changing it at any other time would
 * mean a push could silently repoint what everybody sees when they open the
 * repository, so it is only offered when the branch the row names does not
 * exist and exactly one branch was created.
 */
export function adoptedDefaultBranch(
  updates: readonly RefUpdate[],
  currentDefault: string,
  existingBranches: readonly string[],
): string | null {
  if (existingBranches.includes(currentDefault))
    return null

  const created = branchUpdates(updates).filter(update => update.change === 'created')
  if (created.length !== 1)
    return null

  return created[0]!.name === currentDefault ? null : created[0]!.name
}
