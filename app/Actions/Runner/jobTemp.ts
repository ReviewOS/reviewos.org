import { join } from 'node:path'

/**
 * The job's own temporary directory (`RUNNER_TEMP`, and `TMPDIR` for the tools
 * its steps run).
 *
 * The name is one letter because programs put Unix sockets in here, and Linux
 * allows a socket's whole path 107 bytes. Chrome's
 * `com.google.Chrome.XXXXXX/SingletonSocket` takes 41 of them, and a runner
 * whose workspaces live under a home directory spends most of the rest: with
 * `temp`, the first job number of five digits took it to 108 and every browser
 * suite on that machine died with "Socket path too long".
 */
export function jobTemp(workspace: string): string {
  return join(workspace, '.reviewos-runner', 't')
}
