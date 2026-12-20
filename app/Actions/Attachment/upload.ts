/**
 * Taking an uploaded file and turning it into something a body can reference.
 *
 * Shared, because two forms and one endpoint all do it: the new-issue form, the
 * comment form, and `UploadAttachmentAction` for anything driving this over the
 * API. Written once so the checks cannot differ between them - a size limit
 * enforced on two of the three paths is a size limit that is not enforced.
 */

import type { MalwarePolicy, MalwareScanner } from '../Security/malware'
import type { AttachmentKind } from './storage'
import { normalizeMalwarePolicy, repositoryMalwarePolicy, scanMalwareBytes } from '../Security/malware'
import { dbTimestamp } from '../Support/sql'
import {
  ATTACHMENT_BYTES_PER_HOUR,
  attachmentBlobKey, attachmentUrl,
  kindFor,
  markdownFor,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_REQUEST,
  newAttachmentKey,
  safeFilename,
  sniff,
} from './storage'

/** What a request hands over. Narrower than the router's type, so this is testable. */
export interface UploadedFile {
  originalName?: string
  filename?: string
  mimetype?: string
  size?: number
  buffer?: ArrayBuffer
}

/**
 * The framework's upload, as far as this file reads it.
 *
 * `request.file()` and `request.getFiles()` answer `@stacksjs/storage`'s
 * `UploadedFile`, which has `name`, `mimeType` and an async `arrayBuffer()` -
 * and none of the `buffer`, `originalName` or `mimetype` the shape above was
 * written against. So every upload arrived looking empty: the API answered
 * "No file was uploaded" to a request carrying one, and a file picked beside a
 * comment was skipped without a word. Both shapes are accepted, and the
 * framework's is read into the plain one before anything looks at it.
 */
export interface FrameworkUpload {
  name?: string
  mimeType?: string
  size?: number
  arrayBuffer?: () => Promise<ArrayBuffer>
  getClientOriginalName?: () => string
  getClientMimeType?: () => string
}

export async function readUpload(file: UploadedFile | FrameworkUpload | null | undefined): Promise<UploadedFile> {
  if (!file)
    return {}

  const plain = file as UploadedFile
  if (plain.buffer)
    return plain

  const framework = file as FrameworkUpload
  const buffer = typeof framework.arrayBuffer === 'function' ? await framework.arrayBuffer() : undefined

  return {
    originalName: framework.name ?? framework.getClientOriginalName?.() ?? '',
    mimetype: framework.mimeType ?? framework.getClientMimeType?.() ?? '',
    size: buffer?.byteLength ?? Number(framework.size ?? 0),
    buffer,
  }
}

export type UploadResult =
  | { ok: true, key: string, url: string, markdown: string, filename: string, kind: AttachmentKind, bytes: number }
  | { ok: false, error: string, status: number }

/**
 * Decide what a file is, and whether it may be stored.
 *
 * Pure, and the whole policy: the bytes are read before the claim is believed,
 * and where the two disagree the bytes win. That is what stops an HTML document
 * being uploaded as `image/png` and later served with a content type a browser
 * is willing to render.
 */
export function inspect(file: UploadedFile): { ok: true, kind: AttachmentKind, bytes: Uint8Array } | { ok: false, error: string, status: number } {
  const buffer = file.buffer
  if (!buffer)
    return { ok: false, error: 'No file was uploaded', status: 422 }

  const bytes = new Uint8Array(buffer)

  if (bytes.byteLength === 0)
    return { ok: false, error: 'That file is empty', status: 422 }

  if (bytes.byteLength > MAX_ATTACHMENT_BYTES)
    return { ok: false, error: 'That file is too large', status: 413 }

  const sniffed = sniff(bytes)
  const claimed = String(file.mimetype ?? '')

  const kind = kindFor(sniffed ?? claimed)
  if (!kind)
    return { ok: false, error: 'That kind of file cannot be attached here', status: 415 }

  // Every format served in place has a signature to read, so a file that claims
  // to be one and does not begin like one is lying. This is the check that
  // matters: without it an HTML document uploaded as `image/png` is stored as
  // `image/png`, and later served with a content type the browser is happy to
  // render from this origin. The claim is believed only where there is nothing
  // to read - text, JSON, SVG - and all of those are downloads either way.
  if (kind.inline && sniffed === null)
    return { ok: false, error: 'That file is not the kind of image it says it is', status: 415 }

  return { ok: true, kind, bytes }
}

/**
 * Store a file and record it.
 *
 * Written to disk before the row exists, and the row is what makes it
 * reachable: a failed insert leaves bytes nobody can name, which is a cleanup
 * job. The other order leaves a row pointing at nothing, which is a broken
 * image in somebody's issue forever.
 */
export interface StoreAttachmentOptions {
  policy?: MalwarePolicy
  scanner?: MalwareScanner
  onWarning?: (detail: { filename: string, signature: string, reason: string }) => void
}

export async function storeAttachment(
  upload: UploadedFile | FrameworkUpload,
  repositoryId: number,
  uploaderId: number | null,
  options: StoreAttachmentOptions = {},
): Promise<UploadResult> {
  const file = await readUpload(upload)
  const inspected = inspect(file)
  if (!inspected.ok)
    return inspected

  const { kind, bytes } = inspected

  const key = newAttachmentKey()
  const filename = safeFilename(String(file.originalName ?? file.filename ?? ''), key, kind.extension)

  // Scan inspected bytes before writing to blob storage or inserting a DB row.
  const verdict = await scanMalwareBytes(
    bytes,
    { surface: 'attachment', name: filename, repositoryId },
    options.scanner,
  )
  if (!verdict.clean) {
    const policy = options.policy
      ? normalizeMalwarePolicy(options.policy)
      : await repositoryMalwarePolicy(repositoryId)
    if (policy === 'warn') {
      options.onWarning?.({ filename, signature: verdict.signature, reason: verdict.reason })
    }
    else {
      return { ok: false, error: `Attachment refused: ${verdict.reason}`, status: 422 }
    }
  }

  // After the scan, so malware is refused on its own terms whatever the
  // allowance would say, and before anything is written.
  if (uploaderId && await overHourlyAllowance(uploaderId, bytes.byteLength))
    return { ok: false, error: 'That is more than one account may upload in an hour. Try again later.', status: 429 }

  // Through the store, which for a local instance writes exactly where
  // attachments have always been - `attachments/aa/bb/key` under the store's
  // `storage` root is the same file `attachmentPath` names.
  const { blobStore } = await import('../Git/blobs')
  const store = await blobStore()
  await store.put(attachmentBlobKey(key)!, bytes)

  await db
    .insertInto('attachments')
    .values({
      key,
      repository_id: repositoryId,
      uploader_id: uploaderId,
      filename,
      content_type: kind.contentType,
      byte_size: bytes.byteLength,
    })
    .execute()

  return {
    ok: true,
    key,
    url: attachmentUrl(key),
    markdown: markdownFor(kind, key, filename),
    filename,
    kind,
    bytes: bytes.byteLength,
  }
}

/**
 * Store the files that came in with a form, and return the markdown for them.
 *
 * The page runs no client-side JavaScript, so there is no editor to insert a
 * link into: a file picked next to a comment box is stored when the comment is
 * submitted and appended to what was written. That is the whole flow, and it
 * works with the keyboard, without scripting, and on a phone.
 *
 * A file that is refused does not fail the comment. Somebody who wrote three
 * paragraphs and attached the wrong kind of file should not lose the
 * paragraphs, so the body is saved and the refusal is reported alongside it.
 */
export async function appendAttachments(
  body: string,
  files: ReadonlyArray<UploadedFile | FrameworkUpload>,
  repositoryId: number,
  uploaderId: number | null,
): Promise<{ body: string, attached: string[], refused: string[] }> {
  const attached: string[] = []
  const refused: string[] = []
  let out = body
  let tried = 0

  for (const upload of files) {
    const file = await readUpload(upload)
    if (!file.buffer || file.buffer.byteLength === 0)
      continue

    // Past the cap, the rest are refused together rather than one by one: the
    // comment still saves, and one sentence says why the others did not.
    if (tried >= MAX_ATTACHMENTS_PER_REQUEST) {
      refused.push(`Only ${MAX_ATTACHMENTS_PER_REQUEST} files can be attached at once.`)
      break
    }

    tried += 1

    const stored = await storeAttachment(file, repositoryId, uploaderId)

    if (!stored.ok) {
      refused.push(stored.error)
      continue
    }

    attached.push(stored.key)
    // A blank line before it, so an image lands under the text rather than
    // running into the last sentence.
    out = out.trimEnd() ? `${out.trimEnd()}\n\n${stored.markdown}` : stored.markdown
  }

  return { body: out, attached, refused }
}

/**
 * Whether storing this many more bytes would take an account past its hour.
 *
 * Summed from the attachments it has already stored, which `uploader_id`'s
 * foreign key index makes a narrow read. A rolling window rather than a
 * calendar hour, so there is no boundary to wait for and spend twice across.
 *
 * Checked before the write, and two uploads in flight together can both pass
 * it: the allowance bounds a loop, which is serial, and is not a ledger.
 */
export async function overHourlyAllowance(uploaderId: number, adding: number, nowMs: number = Date.now()): Promise<boolean> {
  const row: any = await db
    .selectFrom('attachments')
    .select([db.fn.sum('byte_size').as('total')])
    .where('uploader_id', '=', uploaderId)
    .where('created_at', '>=', dbTimestamp(new Date(nowMs - 60 * 60 * 1000)))
    .executeTakeFirst()

  return Number(row?.total ?? 0) + adding > ATTACHMENT_BYTES_PER_HOUR
}
