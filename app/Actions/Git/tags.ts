/**
 * A repository's tags, each with the commit it points at, in one git process.
 *
 * The tags page used to list the names and then run `git log -1` once per tag
 * to find each one's commit: two hundred tags was two hundred processes for one
 * page view, every one of them taking a slot in the git semaphore that the
 * diff and the clone paths are also waiting on. `for-each-ref` already knows
 * every tag's target and can print its subject, author and date, so the whole
 * list is one process.
 */

import { runGit } from './git'

export interface TagHead {
  name: string
  /** The commit the tag resolves to, or null for a tag on a tree or a blob. */
  head: { sha: string, subject: string, authorName: string, when: string } | null
}

/** Field separator and record separator, neither of which a ref or a subject can contain. */
const FIELD = '\u0000'
const RECORD = '\u001E'

/**
 * The fields, plain and peeled.
 *
 * An annotated tag is an object of its own: `%(objectname)` names the *tag*,
 * and its subject is the tag message. The `*` forms read the object the tag
 * points at, which is the commit `git log -1 <tag>` used to show. They are
 * empty for a lightweight tag, whose plain fields are already the commit's.
 */
const FORMAT = [
  '%(refname:short)',
  '%(objecttype)',
  '%(objectname)',
  '%(subject)',
  '%(authorname)',
  '%(authordate:iso-strict)',
  '%(*objecttype)',
  '%(*objectname)',
  '%(*subject)',
  '%(*authorname)',
  '%(*authordate:iso-strict)',
].join('%00') + '%1e'

/**
 * Up to `limit` tags, newest first, each with its commit.
 *
 * Newest by `creatordate` - the tagger's date for an annotated tag, the
 * commit's for a lightweight one - which is the order `tagNames` has always
 * used, so the two lists agree.
 */
export async function tagsWithHeads(repositoryPath: string, limit = 200): Promise<TagHead[]> {
  const count = Math.max(1, Math.min(Math.floor(limit) || 200, 1000))

  const result = await runGit(repositoryPath, [
    'for-each-ref',
    `--count=${count}`,
    '--sort=-creatordate',
    `--format=${FORMAT}`,
    'refs/tags',
  ])

  if (!result.ok)
    return []

  return parseTagHeads(result.stdout)
}

/** The parsing half, separate so it can be tested on bytes rather than a repository. */
export function parseTagHeads(output: string): TagHead[] {
  const tags: TagHead[] = []

  for (const raw of String(output ?? '').split(RECORD)) {
    const record = raw.replace(/^\n/, '')

    if (!record)
      continue

    const [name, type, sha, subject, author, when, peeledType, peeledSha, peeledSubject, peeledAuthor, peeledWhen] = record.split(FIELD)

    if (!name)
      continue

    // Peeled first: an annotated tag's own fields describe the tag object.
    const head = peeledSha
      ? (peeledType === 'commit' ? { sha: peeledSha, subject: peeledSubject ?? '', authorName: peeledAuthor ?? '', when: peeledWhen ?? '' } : null)
      : (type === 'commit' && sha ? { sha, subject: subject ?? '', authorName: author ?? '', when: when ?? '' } : null)

    tags.push({ name, head })
  }

  return tags
}
