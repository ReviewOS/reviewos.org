import { userReferences } from '../Actions/Markdown/references'
import { MENTION_LIMIT } from './recipients'

/**
 * The users `@mentioned` in what was just written, for `notify`'s `mentioned`.
 *
 * Mentions are parsed when something is written rather than when it is read, so
 * a notification goes out once. Capped before the lookup, in the order the
 * handles were written, so a body naming a thousand handles costs one bounded
 * query and notifies the first `MENTION_LIMIT`; `notify` then drops anybody who
 * cannot read the repository.
 *
 * Every place a person writes prose takes the same path: a comment, a new
 * issue or pull request, a review, a comment on a line of code. Only the first
 * of those used to, so `@alice please look` in an issue body reached nobody.
 */
export async function mentionedUserIds(...texts: Array<string | null | undefined>): Promise<number[]> {
  const handles = [...new Set(texts.flatMap(text => userReferences(String(text ?? '')).map(reference => reference.handle)))]
    .slice(0, MENTION_LIMIT)

  if (handles.length === 0)
    return []

  const rows = await db.selectFrom('users').select(['id']).where('handle', 'in', handles).execute()

  return rows.map((row: any) => Number(row.id))
}
