import { Action } from '@stacksjs/actions'
import { schema, isEnumInput } from '@stacksjs/validation'
import { mkdir, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { canInOrganization } from '../../Permissions'
import { numberSetting, setting } from '../../Ops/settings'
import { DEFAULT_LABELS } from '../Issue/labels'
import { currentUser, organizationRoleOf, resolveOwner } from '../Identity/lookup'
import { log } from '@stacksjs/logging'
import { initBare } from '../Git/git'
import { connectSharedHooks } from '../Git/sharedHooks'
import { repositoryPath } from '../Git/storage'
import { writeInitialCommit } from './initialCommit'
import { scaffoldFiles } from './scaffold'
import { recordSize } from './size'
import { coerced, readFlag } from '../inputs'
import { refuse } from '../Support/forge'
import { isValidRefName } from '../Git/push'
import { accessTokenAllowsInOrganization, accessTokenMayCreateRepository, refuseOrganizationToken } from '../Tokens/guard'

/**
 * Create a repository: the row and the bare repository on disk.
 *
 * The two are one unit. A row with no repository behind it answers every clone
 * with a confusing error, and a repository on disk with no row is invisible and
 * never garbage collected. If the disk step fails the row is removed again.
 */
export default new Action({
  name: 'CreateRepository',
  description: 'Create a repository for a user or an organization',
  method: 'POST',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    owner: { rule: schema.string() },
    default_branch: { rule: schema.string() },
    description: { rule: schema.string() },
    gitignore: { rule: schema.string() },
    host: { rule: schema.string() },
    license: { rule: schema.string() },
    license_holder: { rule: schema.string() },
    name: { rule: schema.string() },
    readme: { rule: coerced },
    visibility: { rule: schema.string() },
  },

  async handle(request: RequestInstance) {
    const user = await currentUser(request)
    if (!user)
      return refuse(request, 'Unauthenticated', 401)

    const name = String(request.get('name') ?? '').trim()
    const ownerHandle = String(request.get('owner') ?? user.handle).trim().toLowerCase()

    const owner = await resolveOwner(ownerHandle)
    if (!owner)
      return refuse(request, 'No such owner', 404)

    // Creating under an organization needs membership; creating under another
    // person is never allowed.
    if (owner.kind === 'organization') {
      const role = await organizationRoleOf(owner.id, user.id)
      if (!canInOrganization(role, 'repositories:create'))
        return refuse(request, 'Forbidden', 403)

      // The member may; the token they sent has to as well. A token narrowed
      // to one repository, or to another organization, created repositories
      // here because only the person behind it was asked.
      if (!await accessTokenAllowsInOrganization(request, owner.id, 'repositories:create'))
        return refuseOrganizationToken(request, 'repositories:create')
    }
    else if (owner.id !== user.id) {
      return refuse(request, 'Forbidden', 403)
    }
    else if (!await accessTokenMayCreateRepository(request)) {
      return refuse(request, 'Creating a repository with a token needs one that reaches every repository and carries administration write', 403)
    }

    /*
     * The per-account limit, on a personal repository only.
     *
     * An organization's repositories are the organization's, and counting them
     * against whoever happened to press the button would make the limit depend
     * on which member did - which is not a rule anybody could predict. A shared
     * instance that wants to bound an organization wants a different setting,
     * and there is no point inventing one nothing asks for.
     */
    const limit = await numberSetting('max_repositories_per_user')

    if (limit > 0 && owner.kind === 'user') {
      // `db.fn.count`, the shape `app/Actions/Repo/counters.ts` uses. The
      // callback form other query builders take is not supported here, and it
      // fails at runtime rather than at the type check.
      const owned = await db
        .selectFrom('repositories')
        .select(db.fn.count('id').as('n'))
        .where('owner_type', '=', 'user')
        .where('owner_id', '=', owner.id)
        .executeTakeFirst()

      if (Number(owned?.n ?? 0) >= limit)
        return refuse(request, `This instance allows ${limit} repositories per account.`, 422)
    }

    const resolved = repositoryPath(owner.handle, name)
    if (!resolved.ok)
      return refuse(request, 'That repository name cannot be used', 422)

    const clash = await db
      .selectFrom('repositories')
      .select(['id'])
      .where('owner_type', '=', owner.kind)
      .where('owner_id', '=', owner.id)
      .where('name', '=', name)
      .executeTakeFirst()

    if (clash)
      return refuse(request, 'A repository with that name already exists', 409)

    /*
     * The instance's default when the caller does not say, rather than `public`.
     *
     * A company instance almost always wants `private`, and getting it wrong
     * once is a repository that was public for however long it took somebody to
     * notice. A caller that names a visibility still gets what it asked for -
     * this is a default, not a policy, and a policy that overrode an explicit
     * request would break every client that sends one.
     */
    const asked = String(request.get('visibility') ?? '').trim()
    const visibility = asked || await setting('default_repository_visibility')

    if (!isEnumInput(visibility, ['public', 'private', 'internal']))
      return refuse(request, 'Unknown visibility', 422)

    /*
     * A branch name git would accept, checked before it reaches `git init` and
     * the row. It went in unchecked, so `../x` or `--orphan` became a default
     * branch the clone, the browser and every merge then had to cope with.
     */
    const defaultBranch = String(request.get('default_branch') ?? '').trim() || 'main'

    if (defaultBranch.startsWith('-') || !isValidRefName(`refs/heads/${defaultBranch}`))
      return refuse(request, 'That default branch is not a name git accepts', 422)

    const created = await db
      .insertInto('repositories')
      .values({
        owner_type: owner.kind,
        owner_id: owner.id,
        name,
        description: String(request.get('description') ?? ''),
        visibility,
        default_branch: defaultBranch,
        disk_path: resolved.relative!,
      })
      .returning(['id'])
      .executeTakeFirst()

    const repositoryId = Number(created?.id)
    let madeDirectory = false

    try {
      await mkdir(dirname(resolved.path!), { recursive: true })

      /*
       * The repository's own directory, created exclusively: not recursive,
       * so it fails if anything is already there.
       *
       * `git init --bare` on an existing repository is a reinitialization and
       * succeeds, so a directory left behind - a delete whose move aside
       * failed, a crashed creation, a restore - was adopted whole: the new,
       * empty repository opened with somebody else's branches, history and
       * hooks. A leftover is refused, and an operator decides what it is.
       */
      try {
        await mkdir(resolved.path!)
        madeDirectory = true
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST')
          throw new RepositoryDirectoryExists()
        throw error
      }

      const init = await initBare(resolved.path!, defaultBranch)
      if (!init.ok)
        throw new Error(init.stderr || 'git init failed')

      // Point it at the shared hooks, so a push into it reaches the
      // application. Not fatal if it fails: the repository works, clones and
      // accepts pushes without it, and what is lost is the timeline entry
      // rather than the commits. A repository that exists with no history
      // recording beats no repository at all, and `buddy git:hooks` repairs it.
      await connectSharedHooks(resolved.path!, resolved.relative)
    }
    catch (error) {
      await db.deleteFrom('repositories').where('id', '=', repositoryId).execute()
      // Only the directory this request made, by the exact path it made it
      // at, so a retry is not refused by the half-initialised remains of this
      // one. Never a leftover it found: that is not this request's to remove.
      if (madeDirectory)
        await rm(resolved.path!, { recursive: true, force: true }).catch(() => undefined)
      if (error instanceof RepositoryDirectoryExists)
        return refuse(request, 'Something is already stored under that repository name. An administrator has to clear it first.', 409)
      throw error
    }

    // A first commit, when one was asked for.
    //
    // Not by default, and that is the important half: somebody creating a
    // repository to push an existing history into must get an empty one, or
    // their first push is a non-fast-forward rejection against a commit they
    // never made. So an empty repository stays what you get unless a file is
    // named.
    const scaffold = scaffoldFiles({
      repository: name,
      description: String(request.get('description') ?? ''),
      readme: (readFlag(request.get('readme')) ?? false),
      gitignore: request.get('gitignore'),
      license: request.get('license'),
      holder: String(request.get('license_holder') ?? '') || owner.handle,
    })

    let initialCommit: string | null = null

    if (scaffold.length > 0) {
      const written = await writeInitialCommit(resolved.path!, defaultBranch, scaffold, {
        name: user.handle,
        // A local address rather than the account's own: the commit is made by
        // the server on somebody's behalf, and putting their real address in a
        // commit they did not write publishes it to everyone who clones.
        email: `${user.handle}@users.noreply.${String(request.get('host') ?? 'localhost')}`,
      })

      if (written.ok) {
        initialCommit = written.sha ?? null
        await recordSize(repositoryId, resolved.path!)
      }
      else {
        // The repository exists and works; it is simply empty. Failing the
        // creation over a README would throw away a repository somebody can
        // push to for the sake of a file they can add in one commit.
        log.warn(`[repo] could not write the initial commit for ${resolved.relative}: ${written.error}`)
      }
    }

    // The starting vocabulary for triage. Without it the first person to file
    // an issue has to invent a taxonomy before they can label anything.
    await db
      .insertInto('repository_labels')
      .values(DEFAULT_LABELS.map(label => ({
        repository_id: repositoryId,
        name: label.name,
        color: label.color,
        description: label.description,
        is_default: true,
      })))
      .execute()

    return response.json({
      id: repositoryId,
      owner: owner.handle,
      name,
      visibility,
      default_branch: defaultBranch,
      clone_url: `/${owner.handle}/${name}.git`,
      initial_commit: initialCommit,
    }, 201)
  },
})

/** A directory is already where a new repository would go. */
class RepositoryDirectoryExists extends Error {
  constructor() {
    super('A repository directory already exists at that path')
    this.name = 'RepositoryDirectoryExists'
  }
}
