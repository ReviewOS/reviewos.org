import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { browseContext, browsePath, contentCacheControl, serverBusy } from '../Browse/context'
import { rawHeaders } from './download'
import { isUnavailable, runGit, spawnGitLimited } from './git'
import { stdoutStream } from './stream'

/**
 * A file's bytes, exactly as they are stored.
 *
 * Streamed from `git cat-file` rather than read into memory. A raw URL is what
 * people point `curl` and build scripts at, so the file that goes through it is
 * routinely the largest one in the repository - a lockfile, a fixture, a model
 * checkpoint - and buffering it means one request can hold that much memory for
 * as long as the client takes to read it.
 *
 * The response is never served as its own type. See `download.ts` for why: a
 * repository is somebody else's content, and `index.html` served as HTML from
 * this origin runs script with this application's cookies.
 */
export default new Action({
  name: 'RawFile',
  description: 'Serve a file from a repository, unrendered',
  method: 'GET',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    owner: { rule: schema.string() },
    repo: { rule: schema.string() },
    inline: { rule: schema.string() },
    path: { rule: schema.string() },
    ref: { rule: schema.string() },
  },

  async handle(request: RequestInstance) {
    const browse = await browseContext(request)
    if (!browse.ok)
      return response.json({ error: browse.error }, browse.status)

    const path = browsePath(request.get('path'))
    if (!path)
      return response.json({ error: 'No path given' }, 422)

    const { diskPath, ref } = browse.context

    // Asked first, so a missing file is a 404 rather than an empty 200: once
    // the stream has started there is no status left to change. Sequential
    // acquisitions, never nested: the type probe's slot is released before
    // the blob's is taken, which is the semaphore's structural deadlock rule.
    //
    // Through `runGit`, so the probe has a timeout and says why it failed: the
    // bespoke reader it replaces waited on `close` with no timeout at all, and
    // read a busy or slow git as "not a blob", which answered 404.
    const kind = await runGit(diskPath, ['cat-file', '-t', `${ref}:${path}`], { timeoutMs: 10_000, maxBytes: 64 })
    if (isUnavailable(kind))
      return serverBusy()

    if (!kind.ok || kind.stdout.trim() !== 'blob')
      return response.json({ error: 'No such file at that ref' }, 404)

    const child = await spawnGitLimited('interactive', diskPath, ['cat-file', 'blob', `${ref}:${path}`])
    if (!child)
      return serverBusy()

    // git tells us nothing about whether the blob is text until it has been
    // read, and the whole point here is not to read it. `--textconv` would, and
    // runs repository-configured filters. So the guess comes from the request:
    // anything the caller wants shown inline has to say so, and the default is
    // the safe one.
    const inline = String(request.get('inline') ?? '') === '1'
    const headers = rawHeaders(path, !inline)

    // Pull-based (`stdoutStream`), so a slow reader of a large blob slows git
    // rather than buffering the file in this process.
    return new Response(stdoutStream(child), {
      headers: {
        'Content-Type': headers.contentType,
        'Content-Disposition': headers.disposition,
        'X-Content-Type-Options': 'nosniff',
        // A ref may move, so only an immutable request may be cached hard, and
        // only a public repository's bytes by a cache that is not the reader's.
        'Cache-Control': contentCacheControl(browse.context.repository, ref),
      },
    })
  },
})
