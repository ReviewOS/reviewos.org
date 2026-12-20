import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { isFullSha, isUnavailable, runGit } from '../Git/git'
import { browseContext, browsePath, serverBusy } from './context'
import { commitHistory } from './load'

/** How many commits one request may ask for. */
const MAX_LIMIT = 100

/** A cursor: the tip the first page was read from, and how far into its walk the next page starts. */
const CURSOR = /^([0-9a-f]{40})\.(\d{1,7})$/

/** Encode where the next page starts. Exported for the test. */
export function commitsCursor(tip: string, offset: number): string {
  return `${tip}.${offset}`
}

/** Decode a cursor, or null for anything else - including the bare sha an older cursor was. */
export function parseCommitsCursor(value: string): { tip: string, offset: number } | null {
  const matched = CURSOR.exec(value)

  return matched ? { tip: matched[1]!, offset: Number(matched[2]) } : null
}

/**
 * History at a ref, newest first, optionally scoped to a path.
 *
 * Paged by a cursor that pins **the tip** and counts into one walk of it.
 *
 * Pinned, because history is append-only at the tip: a push while somebody is
 * on page three shifts every commit down by one, and an offset from a moving
 * ref then shows them a commit they have already seen. The tip's sha is a
 * fixed point no push can move, so the offset is stable.
 *
 * One walk, because the cursor used to be the first commit of the next page
 * and the next page was `git log <that commit>`. In a merge history that is a
 * different walk: the log of the tip interleaves both parents by date, and the
 * log of a commit on one side reaches nothing on the other - every
 * other-parent commit dated before the cut was skipped, silently, on every
 * page. `--skip` continues the walk that was started.
 *
 * A bare sha in `before` (what older cursors were) still works the old way.
 */
export default new Action({
  name: 'BrowseCommits',
  description: 'List commits at a ref',
  method: 'GET',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    owner: { rule: schema.string() },
    repo: { rule: schema.string() },
    before: { rule: schema.string() },
    limit: { rule: schema.number() },
    path: { rule: schema.string() },
    ref: { rule: schema.string() },
  },

  async handle(request: RequestInstance) {
    const browse = await browseContext(request)
    if (!browse.ok)
      return response.json({ error: browse.error }, browse.status)

    const path = browsePath(request.get('path'))
    if (path === null)
      return response.json({ error: 'That path cannot be used' }, 422)

    const requested = Number(request.get('limit') ?? 30)
    const limit = Number.isFinite(requested) ? Math.max(1, Math.min(requested, MAX_LIMIT)) : 30

    const { diskPath, ref } = browse.context
    const before = String(request.get('before') ?? '').trim()
    const cursor = parseCommitsCursor(before)

    let tip: string
    let offset = 0
    let legacy = false

    if (cursor) {
      tip = cursor.tip
      offset = cursor.offset
    }
    else if (before) {
      // An older cursor: the first commit of the page. Read from it as
      // before, and continue with a proper cursor from here on.
      tip = before
      legacy = true
    }
    else {
      // Resolved before the log, so the walk and the cursor name the same tip
      // even if a push lands between the two.
      const resolved = await runGit(diskPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
      if (isUnavailable(resolved))
        return serverBusy()
      const sha = resolved.stdout.trim()
      tip = resolved.ok && isFullSha(sha) ? sha : ref
    }

    // One extra, so the answer knows whether there is another page without a
    // second query.
    const commits = await commitHistory(diskPath, tip, path, limit + 1, offset)
    const page = commits.slice(0, limit)

    // A legacy cursor's tip may be abbreviated or a ref; the next cursor needs
    // the sha, and the first commit of this page is that commit.
    const pinned = legacy ? (isFullSha(tip) ? tip : page[0]?.sha ?? tip) : tip

    return response.json({
      ref,
      path,
      commits: page,
      next: commits.length > limit && isFullSha(pinned) ? commitsCursor(pinned, offset + limit) : null,
    })
  },
})
