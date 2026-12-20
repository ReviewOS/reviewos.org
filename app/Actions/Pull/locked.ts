/**
 * Whether a pull request's conversation is locked.
 *
 * The lock lives on the shadow `issues` row, because a pull request's number is
 * an issue number and locking is something done to the conversation rather than
 * to the change. `CommentOnIssueAction` read it; the two doors that write into a
 * pull request's diff - a line comment and a review body - did not, so locking
 * a heated pull request stopped exactly one of the three ways to keep posting.
 */
export async function conversationLocked(repositoryId: number, number: number): Promise<boolean> {
  const row = await db
    .selectFrom('issues')
    .select(['locked'])
    .where('repository_id', '=', repositoryId)
    .where('number', '=', number)
    .executeTakeFirst()

  return Boolean(row?.locked)
}
