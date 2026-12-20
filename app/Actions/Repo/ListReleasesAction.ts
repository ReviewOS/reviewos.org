import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { browseContext } from '../Browse/context'
import { authorizeRepository } from './authorize'
import { isDraft, latestRelease, sortReleases } from './releases'

/**
 * A repository's releases, newest version first.
 *
 * Ordered by version rather than by publication date. Sorting by date is the
 * obvious implementation and is wrong in the case that matters: a patch
 * backported to an old branch and published today would sit at the top of the
 * list and be what the download button offers.
 *
 * Drafts are visible only to somebody who could have written them. A draft is
 * release notes being prepared, and the whole reason to have drafts is that a
 * half-written changelog on a public page is worse than no page.
 */
export default new Action({
  name: 'ListReleases',
  description: 'List a repository releases',
  method: 'GET',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    owner: { rule: schema.string() },
    repo: { rule: schema.string() },
    ref: { rule: schema.string() },
  },

  async handle(request: RequestInstance) {
    const browse = await browseContext(request)
    if (!browse.ok)
      return response.json({ error: browse.error }, browse.status)

    const { repository, viewerId } = browse.context

    const rows = await db
      .selectFrom('releases')
      .selectAll()
      .where('repository_id', '=', Number(repository.id))
      .execute()

    // Read access is not enough to see a draft, and browseContext has already
    // established that the caller can read. Asked separately rather than
    // folded into the query so the rule is legible.
    const maySeeDrafts = viewerId !== null && await mayEditReleases(request)
    const visible = maySeeDrafts ? rows : rows.filter(row => !isDraft(row))

    const releases = sortReleases(visible).map(release => ({
      id: Number(release.id),
      tag_name: release.tag_name,
      name: release.name || release.tag_name,
      // `notes` on the row, `body` in the response: the column is shared with
      // the framework's library releases, and the API word for a release's
      // text is the one the rest of this API uses for an issue or a comment.
      body: release.notes ?? '',
      target_sha: release.target_sha ?? null,
      status: release.status,
      is_draft: isDraft(release),
      is_prerelease: Boolean(release.is_prerelease),
      published_at: release.published_at ?? null,
    }))

    return response.json({
      releases,
      // Named rather than left to the caller to work out, because "the latest
      // release" is the one thing every install script asks for and the one
      // most likely to be got wrong by taking the first entry of a list.
      latest: latestRelease(releases)?.tag_name ?? null,
    })
  },
})

/**
 * Whether the caller may see drafts, which is whether they may write releases.
 *
 * Through `authorizeRepository` and the ability the release endpoints and the
 * releases page use, `repository:settings`, so the list and the page answer the
 * same question the same way. This had its own query over the collaborator and
 * organization tables, which saw neither team grants nor a token's narrowing,
 * and counted an organization role the rest of the product would not have: one
 * still pending, or one held without the second factor the organization
 * requires. A draft is somebody's half-written changelog, and the rule for who
 * may read it must be the one that decides who may write it.
 */
async function mayEditReleases(request: RequestInstance): Promise<boolean> {
  const auth = await authorizeRepository(request, 'repository:read')

  return auth.ok && auth.context.can('repository:settings')
}
