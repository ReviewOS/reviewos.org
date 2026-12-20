import { Action } from '@stacksjs/actions'
import { canOnRepository } from '../../Permissions'
import { tokenAllows, tokenReaches } from '../../TokenScopes'
import { permissionOn } from '../Git/access'
import { currentActor } from '../Identity/lookup'
import { fineGrainedToken } from '../Repo/authorize'
import { attachmentBlobKey, isAttachmentKey, kindFor } from './storage'

/**
 * Serve an uploaded file.
 *
 * Through an action rather than as a static file, because an attachment on a
 * private repository's issue is exactly as private as the issue, and a
 * directory served by the web server cannot know that. An unguessable key is
 * not access control; it is a name.
 *
 * Two rules hold everything up, and both are about the browser rather than
 * about the file:
 *
 * - **`nosniff`, always.** Without it a browser is free to decide a response is
 *   HTML because it looks like HTML, whatever the content type says, and a
 *   same-origin HTML document uploaded by a stranger is stored cross-site
 *   scripting with extra steps.
 * - **Inline for a short list, a download for everything else.** The list is
 *   raster images, which a browser cannot be talked into executing. An SVG is
 *   not on it: it is a document with scripting in it that happens to look like
 *   an image.
 */
export default new Action({
  name: 'ServeAttachment',
  description: 'Serve an uploaded attachment, if the reader may see its repository',
  method: 'GET',

  async handle(request: RequestInstance) {
    // Read off the path rather than through the router's parameter bag, the
    // same way the git routes do: these URLs are mounted at the root and the
    // last segment is the whole request.
    const key = new URL(request.url).pathname.split('/').pop() ?? ''

    // A key is 32 hex characters or it is not a key, so there is nothing to
    // sanitize and no path to escape from.
    if (!isAttachmentKey(key))
      return response.json({ error: 'Not found' }, 404)

    const attachment = await db
      .selectFrom('attachments')
      .select(['key', 'repository_id', 'filename', 'content_type', 'byte_size'])
      .where('key', '=', key)
      .executeTakeFirst()

    if (!attachment)
      return response.json({ error: 'Not found' }, 404)

    const repository = await db
      .selectFrom('repositories')
      // The whole row: the permission check below is the same function every
      // page asks, and it reads more than these four.
      .selectAll()
      .where('id', '=', Number(attachment.repository_id))
      .executeTakeFirst()

    if (!repository)
      return response.json({ error: 'Not found' }, 404)

    /*
     * The caller, by whatever credential they brought.
     *
     * A browser brings a session, and `currentUser` alone answered that. A CLI
     * or an agent brings a `ros_` token, and `currentUser` refuses to resolve
     * one on purpose - so an attachment a script had just uploaded to a private
     * repository answered it 404, which reads as the upload having been lost.
     * The token is resolved the way `authorizeRepository` resolves it, and
     * narrows the same way: it must reach this repository and carry
     * `repository:read`, on top of its owner being able to read it.
     */
    const token = await fineGrainedToken(request)
    if (token === 'rejected')
      return response.json({ error: 'Unauthenticated' }, 401)

    const { user } = await currentActor(request)
    const grants = await permissionOn(repository, user?.id ?? null)

    const mayRead = canOnRepository({
      userId: user?.id ?? null,
      visibility: repository.visibility,
      ownerUserId: repository.owner_type === 'user' ? Number(repository.owner_id) : null,
      ...grants,
    }, 'repository:read')
      && (!token || (
        tokenReaches(token.reach, { id: Number(repository.id), owner_type: repository.owner_type, owner_id: Number(repository.owner_id) })
        && tokenAllows(token.grants, 'repository:read')
      ))

    // Missing rather than forbidden, the same answer the repository itself
    // gives: "you are not allowed to see this" confirms it exists.
    if (!mayRead)
      return response.json({ error: 'Not found' }, 404)

    const { blobStore } = await import('../Git/blobs')
    const store = await blobStore()
    const stream = await store.get(attachmentBlobKey(key)!)

    if (!stream)
      return response.json({ error: 'Not found' }, 404)

    const kind = kindFor(String(attachment.content_type))
    const disposition = kind?.inline ? 'inline' : 'attachment'

    return new Response(stream, {
      headers: {
        // The stored type, not the requested one. The stored type was decided
        // by reading the bytes when the file arrived.
        'Content-Type': String(attachment.content_type),
        'Content-Length': String(attachment.byte_size),
        'X-Content-Type-Options': 'nosniff',
        // The filename is quoted and was reduced to ordinary filename
        // characters before it was stored, so there is nothing in it that can
        // end the header early.
        'Content-Disposition': `${disposition}; filename="${attachment.filename}"`,
        // Private, because the answer depends on who asked. A shared cache that
        // kept this would hand a private repository's screenshot to the next
        // person who asked for the same URL.
        'Cache-Control': 'private, max-age=31536000, immutable',
      },
    })
  },
})
