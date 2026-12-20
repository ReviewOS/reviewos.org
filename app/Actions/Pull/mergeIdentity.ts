import { db } from '@stacksjs/database'

/** The address a commit names a person by: never their real one. */
function noreply(handle: string): string {
  return `${handle}@users.noreply.reviewos.org`
}

/**
 * Who a merge commit names as author and committer.
 *
 * A squash is the author's change rewritten as one commit, so the author is the
 * pull request's author and the merger is the committer, which is how git
 * already tells "wrote" from "applied". A merge commit and a rebase are the
 * merger's own act: the merge commit is theirs, and a rebase keeps each
 * original commit's author by itself.
 */
export async function mergeIdentity(strategy: string, merger: { handle: string }, authorId: number): Promise<{ authorName: string, authorEmail: string, committerName: string, committerEmail: string }> {
  const committer = { committerName: merger.handle, committerEmail: noreply(merger.handle) }

  if (strategy !== 'squash')
    return { authorName: merger.handle, authorEmail: noreply(merger.handle), ...committer }

  const author: any = authorId
    ? await db.selectFrom('users').select(['handle']).where('id', '=', authorId).executeTakeFirst()
    : null
  const handle = author?.handle ? String(author.handle) : merger.handle

  return { authorName: handle, authorEmail: noreply(handle), ...committer }
}
