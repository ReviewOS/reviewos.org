import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { mkdir, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { auditEvent } from '../../Audit/events'
import { auditFrom } from '../Git/audit'
import { isSafeRef, runGit } from '../Git/git'
import { lfsPrefix, relocateLfsObjects } from '../Git/lfs'
import { repositoryPath } from '../Git/storage'
import { authorizeRepository } from './authorize'
import { allowedWhileArchived, decideSettings } from './settings'
import { coerced, readFlag } from '../inputs'
import { refuse, succeed } from '../Support/forge'

/**
 * Change a repository's settings.
 *
 * One endpoint for all of them, because they share the rule that matters: a
 * rename moves a directory, and the row and the directory have to end up
 * agreeing. Splitting rename into its own endpoint would mean two places that
 * both have to get that right.
 *
 * **The disk move happens before the row is written.** If the move fails the
 * row is untouched and the repository still works under its old name, which is
 * a repository that is fine. The other order gives a row pointing at a
 * directory that is not there, which is a repository nobody can clone and
 * nobody can find to fix. Every check that can refuse runs before the move,
 * and anything that fails after it moves the directory back.
 */
export default new Action({
  name: 'UpdateSettings',
  description: 'Rename, describe, or change the visibility of a repository',
  method: 'PUT',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    owner: { rule: schema.string() },
    repo: { rule: schema.string() },
    allow_merge_commit: { rule: coerced },
    allow_rebase_merge: { rule: coerced },
    allow_squash_merge: { rule: coerced },
    default_branch: { rule: schema.string() },
    default_merge_strategy: { rule: schema.string() },
    delete_branch_on_merge: { rule: coerced },
    description: { rule: schema.string() },
    homepage: { rule: schema.string() },
    is_archived: { rule: coerced },
    is_template: { rule: coerced },
    name: { rule: schema.string() },
    visibility: { rule: schema.string() },
  },

  async handle(request: RequestInstance) {
    // The archive freeze is this action's to apply, below: the unarchive has to
    // get through it and nothing else may, which depends on the fields rather
    // than on the ability.
    const auth = await authorizeRepository(request, 'repository:settings', { archived: 'caller-decides' })
    if (!auth.ok)
      return refuse(request, auth.error, auth.status)

    const { repository, user } = auth.context
    const owner = String(request.get('owner') ?? '').trim().toLowerCase()

    const decision = decideSettings(repository as any, {
      name: request.get('name'),
      description: request.get('description'),
      homepage: request.get('homepage'),
      visibility: request.get('visibility'),
      default_branch: request.get('default_branch'),
      is_archived: readFlag(request.get('is_archived')),
      is_template: readFlag(request.get('is_template')),
      allow_merge_commit: readFlag(request.get('allow_merge_commit')),
      allow_squash_merge: readFlag(request.get('allow_squash_merge')),
      allow_rebase_merge: readFlag(request.get('allow_rebase_merge')),
      delete_branch_on_merge: readFlag(request.get('delete_branch_on_merge')),
      default_merge_strategy: request.get('default_merge_strategy'),
    })

    if (!decision.ok)
      return refuse(request, decision.error, decision.status)

    // Frozen is frozen, except for the change that unfreezes it - otherwise
    // archiving would be irreversible, which is not what anybody means by it.
    if (repository.is_archived && !allowedWhileArchived(decision.changes))
      return refuse(request, 'This repository is archived. Unarchive it first.', 409)

    /*
     * Visibility is decided by an admin, not a maintainer.
     *
     * Going public discloses every commit ever pushed, and going private cuts
     * off everybody who was reading; both are a decision about who may see the
     * repository at all, which is the question `collaborator:manage` answers
     * for one person at a time. The rest of this endpoint stays at
     * `repository:settings`, which is maintain.
     */
    if (decision.changes.visibility !== undefined
      && String(decision.changes.visibility) !== String(repository.visibility)
      && !auth.context.can('collaborator:manage'))
      return refuse(request, 'Only an admin of this repository can change its visibility.', 403)

    const changes = { ...decision.changes }
    const current = repositoryPath(owner, String(repository.name))

    /*
     * Everything that can refuse runs before anything moves.
     *
     * The default-branch check used to run after the rename, so a 422 for a
     * branch that does not exist answered with the directory already under
     * its new name and the row still under its old one - the split this
     * endpoint exists to prevent, produced by a typo in an unrelated field.
     * The branch is checked in the repository as it is now, since a rename
     * does not change what branches it has.
     *
     * `show-ref --verify` rather than `rev-parse --verify`: rev-parse resolves
     * revision expressions, so `main^0` "existed" and was stored as a branch
     * name. show-ref takes a ref name and nothing else.
     */
    if (changes.default_branch) {
      const branch = String(changes.default_branch)

      if (!current.ok || !isSafeRef(branch))
        return refuse(request, 'That branch name cannot be used', 422)

      const exists = await runGit(current.path!, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
      if (!exists.ok)
        return refuse(request, `This repository has no branch called ${branch}`, 422)
    }

    let renamed: { from: string, to: string } | null = null

    if (decision.renamedFrom) {
      const to = repositoryPath(owner, String(changes.name))
      const from = repositoryPath(owner, decision.renamedFrom)

      if (!to.ok || !from.ok)
        return refuse(request, 'That repository name cannot be used', 422)

      // Its own row excluded. The name column compares without case, so a
      // rename that only changes case - `widgets` to `Widgets` - found itself
      // here and was refused as a clash with a repository that does not exist.
      const clash = await db
        .selectFrom('repositories')
        .select(['id'])
        .where('owner_type', '=', repository.owner_type)
        .where('owner_id', '=', repository.owner_id)
        .where('name', '=', String(changes.name))
        .where('id', '!=', Number(repository.id))
        .executeTakeFirst()

      if (clash)
        return refuse(request, 'A repository with that name already exists', 409)

      try {
        await mkdir(dirname(to.path!), { recursive: true })
        await rename(from.path!, to.path!)
      }
      catch (error) {
        return refuse(request, `Could not rename the repository: ${error}`, 500)
      }

      renamed = { from: from.path!, to: to.path! }
      changes.disk_path = to.relative
    }

    // Anything that fails from here puts the directory back, so the row and
    // the disk still agree on the name whichever way the request ends.
    const rollBack = async (): Promise<void> => {
      if (renamed)
        await rename(renamed.to, renamed.from).catch(() => undefined)
    }

    // HEAD as well as the row, because HEAD is what a clone reads. Its result
    // is checked: ignoring it stored a default branch that clones never saw.
    let previousHead: string | null = null
    const livePath = renamed?.to ?? current.path

    if (changes.default_branch && livePath) {
      const head = await runGit(livePath, ['symbolic-ref', '--quiet', 'HEAD'])
      previousHead = head.ok ? head.stdout.trim() || null : null

      const set = await runGit(livePath, ['symbolic-ref', 'HEAD', `refs/heads/${String(changes.default_branch)}`])
      if (!set.ok) {
        await rollBack()
        return refuse(request, 'Could not change the default branch. Nothing was changed.', 500)
      }
    }

    try {
      await db.updateTable('repositories').set(changes).where('id', '=', Number(repository.id)).execute()
    }
    catch (error) {
      if (previousHead && livePath)
        await runGit(livePath, ['symbolic-ref', 'HEAD', previousHead]).catch(() => undefined)
      await rollBack()
      return refuse(request, `Could not save the settings: ${error}`, 500)
    }

    // Large files follow the rename. They are keyed by owner and name, so left
    // where they were every pointer in the renamed repository would resolve to
    // nothing - and a new repository taking the old name would inherit them.
    // After the row, because until then the old name is still the real one.
    if (decision.renamedFrom)
      await relocateLfsObjects(lfsPrefix(owner, decision.renamedFrom), lfsPrefix(owner, String(changes.name))).catch(() => undefined)

    /*
     * Visibility, and only visibility, out of everything this endpoint can
     * change.
     *
     * A rename or a description is a product change with a history somebody can
     * see; going public is a disclosure. Every private repository in an
     * organization was private on somebody's understanding, and the question
     * afterwards is always when it stopped being and who decided - which is not
     * a question the repositories table can answer, since it holds only the
     * state it is in now.
     *
     * Recording the whole settings payload instead would bury that one line
     * under a stream of merge-strategy toggles, and a log people scroll past is
     * a log nobody reads.
     */
    if (changes.visibility && changes.visibility !== repository.visibility) {
      await auditEvent('repository:visibility-changed', {
        subject: { type: 'repository', id: Number(repository.id) },
        actorId: user?.id ?? null,
        ...await auditFrom(request),
        repositoryId: Number(repository.id),
        organizationId: String(repository.owner_type) === 'organization' ? Number(repository.owner_id) : null,
        detail: { from: String(repository.visibility ?? ''), to: String(changes.visibility), name: repository.name },
      })
    }

    return succeed(request, { id: Number(repository.id), ...changes }, 'Settings saved')
  },
})

