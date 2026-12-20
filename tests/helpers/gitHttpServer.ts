/**
 * A git smart-HTTP server for tests, that demands a credential and watches for
 * it in the process list.
 *
 * `git http-backend` behind `Bun.serve`, so a clone or a fetch against it is
 * the real protocol end to end - the same requests a private repository on
 * GitHub, GitLab or Gitea answers - with no network beyond loopback.
 *
 * Two things are recorded, because they are the two ways a credential handed
 * to git goes wrong. Whether it *arrived* (`authorized`), which is what a clone
 * of a private repository needs. And whether it was *visible in `ps`* while the
 * request was in flight (`leakedToArgv`): the client is mid-request when the
 * handler runs, so `git` and `git-remote-http` are alive with whatever argument
 * list they were started with, and a token in a URL is a token in that list.
 */

import { spawnSync } from 'node:child_process'
import process from 'node:process'

export interface GitHttpServer {
  url: string
  /** Requests that carried the expected credential. */
  authorized: number
  /** Requests refused for having no credential or the wrong one. */
  refused: number
  /** Whether the secret was in any process's argument list during a request. */
  leakedToArgv: boolean
  stop: () => void
}

/** Every process's command line, never its environment. */
function processArguments(): string {
  // `-o command` alone: on macOS `-e` would add each process's environment to
  // the line, which is exactly where the credential is meant to be.
  const listed = spawnSync('ps', ['-A', '-ww', '-o', 'command'], { encoding: 'utf8' })

  return String(listed.stdout ?? '')
}

/** Split a CGI response into a status, its headers and its body. */
function parseCgi(output: Uint8Array): { status: number, headers: Headers, body: Uint8Array } {
  const text = new TextDecoder('latin1').decode(output)
  const crlf = text.indexOf('\r\n\r\n')
  const lf = text.indexOf('\n\n')
  const end = crlf >= 0 && (lf < 0 || crlf < lf) ? crlf : lf
  const separator = end === crlf ? 4 : 2

  const head = end >= 0 ? text.slice(0, end) : text
  const body = end >= 0 ? output.slice(end + separator) : new Uint8Array()
  const headers = new Headers()
  let status = 200

  for (const line of head.split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon < 0)
      continue

    const name = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()

    if (name.toLowerCase() === 'status')
      status = Number.parseInt(value, 10) || 200
    else
      headers.append(name, value)
  }

  return { status, headers, body }
}

/**
 * Serve every bare repository under `root` over smart HTTP, requiring Basic
 * authentication whose password is `secret`.
 */
export function serveGitOverHttp(root: string, secret: string): GitHttpServer {
  const state: GitHttpServer = {
    url: '',
    authorized: 0,
    refused: 0,
    leakedToArgv: false,
    stop: () => {},
  }

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request: Request) {
      if (processArguments().includes(secret))
        state.leakedToArgv = true

      const header = request.headers.get('authorization') ?? ''
      const presented = header.startsWith('Basic ')
        ? Buffer.from(header.slice('Basic '.length), 'base64').toString('utf8')
        : ''
      const password = presented.slice(presented.indexOf(':') + 1)

      if (!presented || password !== secret) {
        state.refused += 1

        return new Response('Authentication required', {
          status: 401,
          headers: { 'WWW-Authenticate': 'Basic realm="test"' },
        })
      }

      state.authorized += 1

      const url = new URL(request.url)
      const input = request.method === 'POST' ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array()

      const backend = spawnSync('git', ['http-backend'], {
        input,
        maxBuffer: 64 * 1024 * 1024,
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: '1',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          REQUEST_METHOD: request.method,
          PATH_INFO: decodeURIComponent(url.pathname),
          QUERY_STRING: url.search.replace(/^\?/, ''),
          CONTENT_TYPE: request.headers.get('content-type') ?? '',
          CONTENT_LENGTH: String(input.byteLength),
          HTTP_CONTENT_ENCODING: request.headers.get('content-encoding') ?? '',
          HTTP_GIT_PROTOCOL: request.headers.get('git-protocol') ?? '',
          REMOTE_USER: 'tester',
          REMOTE_ADDR: '127.0.0.1',
        },
      })

      const parsed = parseCgi(new Uint8Array(backend.stdout ?? new Uint8Array()))

      return new Response(parsed.body, { status: parsed.status, headers: parsed.headers })
    },
  })

  state.url = `http://127.0.0.1:${server.port}`
  state.stop = () => server.stop(true)

  return state
}
