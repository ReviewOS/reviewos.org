/** Git compresses larger smart-HTTP requests, including fetch negotiations. */
export class UnsupportedGitContentEncoding extends Error {}

/** A gzip body that decoded past `maxDecodedBytes`. */
export class GitRequestBodyTooLarge extends Error {}

/**
 * The most a gzip request body may decode to by default.
 *
 * git gzips fetch negotiations, which are want and have lines: even a deep
 * negotiation over a very large repository is a few megabytes. Without a
 * bound, a few hundred kilobytes of compressed zeros - sent anonymously, to
 * any public repository - decoded into as much memory as the process had. 64
 * MiB is far past any real negotiation and far short of that.
 */
export const MAX_DECODED_GIT_BODY_BYTES = 64 * 1024 * 1024

/**
 * Decode once at the HTTP boundary while retaining streaming backpressure.
 *
 * A gzip body is counted as it decodes and errors past `maxDecodedBytes`, so
 * a bomb fails at the bound rather than after the allocation. `Infinity` lifts
 * the bound for a caller whose body is meant to be large and streams with
 * backpressure all the way into git.
 */
export function gitRequestBody(
  request: Pick<Request, 'headers' | 'body'>,
  options: { maxDecodedBytes?: number } = {},
): Request['body'] {
  const encoding = (request.headers.get('content-encoding') ?? 'identity').trim().toLowerCase()
  if (encoding !== 'identity' && encoding !== 'gzip')
    throw new UnsupportedGitContentEncoding('Git requests support identity or gzip Content-Encoding')
  if (!request.body || encoding === 'identity')
    return request.body

  const decoded = request.body.pipeThrough(new DecompressionStream('gzip'))
  const limit = options.maxDecodedBytes ?? MAX_DECODED_GIT_BODY_BYTES
  if (!Number.isFinite(limit))
    return decoded

  let seen = 0
  return decoded.pipeThrough(new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
    transform(chunk, controller) {
      seen += chunk.byteLength
      if (seen > limit) {
        controller.error(new GitRequestBodyTooLarge(`Git request body decodes to more than ${limit} bytes`))
        return
      }
      controller.enqueue(chunk)
    },
  }))
}

/**
 * The whole body if it is small, or the same body back to stream if it is not.
 *
 * The pack cache has to read a request to decide whether it is a plain clone,
 * and a clone request is a few hundred bytes of pkt-line. Reading *every*
 * request whole to find that out held each fetch negotiation in memory however
 * large it was - and an anonymous one can be made as large as the sender
 * likes. So at most `limit` bytes are read; a body that ends within that comes
 * back whole, and one that does not comes back as a stream that replays what
 * was read and then continues where it stopped, for git to take with
 * backpressure.
 */
export async function peekGitRequestBody(
  body: ReadableStream<Uint8Array>,
  limit: number,
): Promise<{ whole: Uint8Array } | { stream: ReadableStream<Uint8Array> }> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      const whole = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        whole.set(chunk, offset)
        offset += chunk.byteLength
      }

      return { whole }
    }

    chunks.push(value)
    total += value.byteLength

    if (total > limit)
      break
  }

  const replay = chunks
  return {
    stream: new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = replay.shift()
        if (next) {
          controller.enqueue(next)
          return
        }

        const { done, value } = await reader.read()
        if (done)
          controller.close()
        else
          controller.enqueue(value)
      },
      cancel(reason) {
        return reader.cancel(reason)
      },
    }),
  }
}
