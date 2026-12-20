/**
 * Connect a repository that was just made to the shared hooks.
 *
 * Every path that puts a bare repository on disk calls this, and that is the
 * whole reason it exists. `core.hooksPath` was set by creating and forking, and
 * by `buddy git:hooks` at deploy - so a repository that arrived any other way
 * (an import, a mirror, a profile page, a node rebuilding one from the blob
 * store) ran no hooks until the next deploy. No branch protection, no secret
 * scan, and no post-receive, so a push landed and no pull request head, no
 * check and no timeline entry ever heard about it. Nothing reports a hook that
 * is not configured: git simply has none to run.
 *
 * One function rather than the same two calls at each site, because the sites
 * are where the drift was: each new way of making a repository was written
 * from the one nearest to hand, and the one nearest to hand did not have it.
 */

import { log } from '@stacksjs/logging'
import { installHooks, useSharedHooks } from './hooks'

/**
 * Write the shared hooks directory and point `repositoryPath` at it.
 *
 * Never throws, and the caller decides whether a `false` matters. The
 * repository works without hooks - it clones and accepts pushes - so a failure
 * here is logged rather than unwinding a repository that otherwise exists, and
 * `buddy git:hooks` is what repairs it. `label` is what the warning names; the
 * path is the fallback, since an operator reads it either way.
 */
export async function connectSharedHooks(repositoryPath: string, label: string = repositoryPath): Promise<boolean> {
  try {
    // Idempotent, and cheap: two small files. Written here rather than trusted
    // to have been written at boot, because a command or a job runs in a
    // process that never booted the web server.
    await installHooks()

    if (await useSharedHooks(repositoryPath))
      return true
  }
  catch (error) {
    log.warn(`[git] connecting ${label} to the shared hooks threw: ${error}`)
  }

  log.warn(`[git] could not point ${label} at the shared hooks; pushes will not be checked or recorded until \`buddy git:hooks\` repairs it`)

  return false
}
