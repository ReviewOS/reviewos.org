/**
 * Running the secret detectors over what a push is actually carrying.
 *
 * `./secrets.ts` decides what a credential looks like, on a string. This gets
 * the strings out of git, and the whole difficulty is in one word: quarantine.
 *
 * ## The pushed objects do not exist yet
 *
 * While `pre-receive` runs, git has written the incoming objects into a
 * temporary directory and has *not* linked them into the repository. It tells
 * the hook where they are through the environment:
 *
 *     GIT_QUARANTINE_PATH=…/objects/tmp_objdir-incoming-8kyWBa
 *     GIT_OBJECT_DIRECTORY=…/objects/tmp_objdir-incoming-8kyWBa
 *     GIT_ALTERNATE_OBJECT_DIRECTORIES=…/objects
 *
 * and that environment belongs to the hook process alone. This application is a
 * different process, so without those variables `git cat-file` on the pushed
 * commit answers `could not get object info` - and a scanner built on that
 * would find nothing, report every push clean, and look like it was working.
 *
 * So the hook forwards them and every git invocation here takes them back. When
 * they are absent - scanning history rather than a push - the same code reads
 * the ordinary object store, which is exactly what it should do.
 */

import type { MalwareScanner } from '../Security/malware'
import type { Finding, SecretPattern } from './secrets'
import { Buffer } from 'node:buffer'
import { scanMalwareBytes } from '../Security/malware'
import { isFullSha, killGitTree, runGit, spawnGitLimited } from './git'
import { ZERO_SHA } from './push'
import { assertConfiguredScanBudget, CONFIGURED_SCAN_BUDGET_MS, ConfiguredPatternError } from './patterns'
import { scanDiff } from './secrets'

/** The object directories a push lives in before it is accepted. */
export interface QuarantineEnv {
  GIT_OBJECT_DIRECTORY?: string
  GIT_ALTERNATE_OBJECT_DIRECTORIES?: string
}

/**
 * Keep only the two variables that matter, and only when they look like paths.
 *
 * They arrive over HTTP from the hook, which means they arrive from whatever
 * can reach the endpoint. Handing an arbitrary string to git as an object
 * directory is handing it a filesystem read, so anything that is not an
 * absolute path inside the repository root is dropped - and dropping them is
 * safe, because the worst case is a scan that reads the ordinary object store
 * and finds nothing to complain about.
 */
export function safeQuarantine(raw: unknown, repositoryPath: string): QuarantineEnv {
  const env: QuarantineEnv = {}
  if (!raw || typeof raw !== 'object')
    return env

  const root = repositoryPath.replace(/\/+$/, '')
  const acceptable = (value: unknown): value is string =>
    typeof value === 'string'
    && value.startsWith('/')
    && !value.includes('\0')
    // Every quarantine directory git creates is inside the repository it is
    // for. A path outside it did not come from git.
    && value.split(':').every(part => part.startsWith(`${root}/`) && !part.split('/').includes('..'))

  const offered = raw as Record<string, unknown>
  if (acceptable(offered.GIT_OBJECT_DIRECTORY))
    env.GIT_OBJECT_DIRECTORY = offered.GIT_OBJECT_DIRECTORY

  if (acceptable(offered.GIT_ALTERNATE_OBJECT_DIRECTORIES))
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = offered.GIT_ALTERNATE_OBJECT_DIRECTORIES

  return env
}

/** How many commits of one push are read. Past this it is an import, not a change. */
export const SCAN_COMMIT_LIMIT = 100

/**
 * How much patch text is read per push.
 *
 * A push that adds a vendored dependency is megabytes of diff, and running
 * eighteen patterns over all of it while somebody waits at a prompt is how
 * push protection becomes the reason people stop pushing. Past this the scan
 * reports what it found so far and says it was truncated, which is honest - and
 * the pushes it truncates are the ones least likely to be a credential typed
 * into a config file.
 */
export const SCAN_BYTE_LIMIT = 4 * 1024 * 1024

export interface ScanResult {
  findings: Finding[]
  /** True when the byte or commit limit stopped the scan short. */
  truncated: boolean
  /**
   * True when the scan did not happen: git failed, timed out, or never got a
   * process slot. Distinct from `truncated`, which is a scan that ran to a
   * stated limit. A failed scan is not a clean one, and the push gate refuses
   * it rather than reading the empty findings as a pass.
   */
  failed?: boolean
}

/** Time left before a deadline, in whole milliseconds, never below one. */
function remainingMs(deadline: number | undefined, cap: number): number {
  return deadline === undefined ? cap : Math.max(1, Math.min(cap, Math.ceil(deadline - performance.now())))
}

/**
 * Scan the commits a ref update introduces.
 *
 * `--first-parent` is deliberately *not* used: a merge brings somebody else's
 * commits into this branch, and if one of them carries a credential it is
 * landing here whether it was written here or not.
 *
 * The range for a created branch excludes everything the other refs already
 * reach, for the same reason `ProcessPushJob` does it - the first push of a
 * fork should not re-scan the entire history of the project it forked.
 */
export async function scanUpdate(
  repositoryPath: string,
  before: string,
  after: string,
  options: { quarantine?: QuarantineEnv, extra?: readonly SecretPattern[], excludeRefs?: readonly string[], deadline?: number } = {},
): Promise<ScanResult> {
  if (!isFullSha(after))
    return { findings: [], truncated: false }

  const deadline = options.deadline ?? performance.now() + CONFIGURED_SCAN_BUDGET_MS
  const configured = Boolean(options.extra?.length)
  if (configured)
    assertConfiguredScanBudget(deadline)

  const args = [
    'log',
    // One past the limit, so a push that reaches it can be told from one that
    // ends exactly at it. Asking for the limit itself dropped every older
    // commit without a word: a 150-commit push was scanned as its newest
    // hundred and reported complete, and the fifty it skipped are where a
    // credential added and later "removed" lives.
    `--max-count=${SCAN_COMMIT_LIMIT + 1}`,
    '--patch',
    // No colour, no renames, no context: the added lines are all that is read,
    // and context lines are patch text nobody scans.
    '--no-color',
    '--no-renames',
    '--unified=0',
    // A binary file has no lines to scan and its patch is noise.
    '--no-textconv',
  ]

  let input: string | undefined

  // The zero sha is forty hex characters, so it passes `isFullSha` - and a
  // created branch arrives with exactly that as its `before`. Ranging from it
  // asks git for `000…000..<new>`, which resolves to nothing at all: every
  // newly created branch was scanned as empty and reported clean, which is the
  // one case somebody pushing a secret is most likely to be in.
  if (isFullSha(before) && before !== ZERO_SHA) {
    args.push(`${before}..${after}`)
  }
  else {
    args.push('--stdin')
    input = [after, ...(options.excludeRefs ?? []).map(ref => `^${ref}`)].join('\n')
  }

  // The byte limit rides `maxBytes`, so git is killed at the boundary rather
  // than allowed to print an unbounded patch that gets sliced afterwards -
  // this runs on the push path, where the whole point is that the allocation
  // never happens while somebody waits at a prompt.
  // An unconfigured scan is bounded by the caller's deadline when it gave one,
  // so the gate can answer inside the hook's own timeout.
  const result = await runGit(repositoryPath, args, {
    timeoutMs: configured ? Math.max(1, Math.ceil(deadline - performance.now())) : remainingMs(options.deadline, 20_000),
    deadline: configured || options.deadline !== undefined ? deadline : undefined,
    input,
    maxBytes: SCAN_BYTE_LIMIT,
    // Share the background process limit with the other scans. An incomplete
    // configured check refuses the push; optional scans retain their policy.
    priority: 'background',
    env: options.quarantine as Record<string, string> | undefined,
  })

  const pastCommitLimit = result.ok && countLoggedCommits(result.stdout) > SCAN_COMMIT_LIMIT
  const truncated = result.truncated === true || pastCommitLimit

  if (configured) {
    assertConfiguredScanBudget(deadline)
    if (!result.ok || truncated)
      throw new ConfiguredPatternError(new Error('Configured credential scan could not read the complete patch'))
  }
  // Not "no findings": git did not produce the patch, so nothing was read.
  if (!result.ok)
    return { findings: [], truncated: false, failed: true }

  return { findings: scanDiff(result.stdout, options.extra, deadline), truncated }
}

/**
 * How many commits a default-format `git log --patch` printed.
 *
 * Each starts with `commit <sha>` at the start of a line. Nothing else in the
 * output can: message lines are indented, and with `--unified=0` every patch
 * line starts with `diff`, `index`, `---`, `+++`, `@@`, `+` or `-`.
 */
export function countLoggedCommits(stdout: string): number {
  return stdout.match(/^commit [0-9a-f]{40}/gm)?.length ?? 0
}

/**
 * Every ref except the ones being pushed, to bound a newly created branch.
 *
 * Takes the refs under update rather than one, because a push that creates
 * three branches at once would otherwise have each of them bounded by the other
 * two and report almost nothing.
 */
export async function refsToExclude(
  repositoryPath: string,
  updating: readonly string[],
  quarantine?: QuarantineEnv,
  deadline?: number,
): Promise<string[]> {
  if (deadline !== undefined)
    assertConfiguredScanBudget(deadline)
  const result = await runGit(repositoryPath, ['for-each-ref', '--format=%(refname)'], {
    env: quarantine as Record<string, string> | undefined,
    timeoutMs: deadline === undefined ? undefined : Math.max(1, Math.ceil(deadline - performance.now())),
    deadline,
  })

  if (deadline !== undefined) {
    assertConfiguredScanBudget(deadline)
    if (!result.ok)
      throw new ConfiguredPatternError(new Error('Configured credential scan could not read repository references'))
  }

  if (!result.ok)
    return []

  const excluded = new Set(updating)

  return result.stdout
    .split('\n')
    .map(line => line.trim())
    .filter(ref => ref.length > 0 && !excluded.has(ref))
}

/**
 * One line per finding, as git will print it.
 *
 * Grouped by file and capped, because a `.env` committed by accident produces
 * one finding per line and a wall of forty is a wall nobody reads to the end
 * of - and the pusher only needs enough to know what to do, which is the same
 * thing in every case: take the file out of the commit.
 */
export const REPORT_LIMIT = 10

export function reportLines(findings: readonly Finding[], truncated = false): string[] {
  const lines: string[] = []

  for (const finding of findings.slice(0, REPORT_LIMIT)) {
    const where = finding.path ? `${finding.path}:${finding.line}` : `line ${finding.line}`
    lines.push(`  ${where}  looks like ${finding.name} (${finding.excerpt})`)
  }

  if (findings.length > REPORT_LIMIT)
    lines.push(`  ...and ${findings.length - REPORT_LIMIT} more`)

  if (truncated)
    lines.push('  (the push was too large to scan completely)')

  return lines
}

/** Per-push cap on new blobs inspected by the malware pass. */
export const MALWARE_BLOB_LIMIT = 500
/** Maximum size of a single blob read from git quarantine for malware scanning. */
export const MALWARE_MAX_BLOB_BYTES = 16 * 1024 * 1024
/** Total byte budget across all blobs scanned in one ref update. */
export const MALWARE_TOTAL_BYTE_LIMIT = 64 * 1024 * 1024

export interface MalwareBlobFinding {
  oid: string
  path: string
  signature: string
  reason: string
}

export interface MalwareScanResult {
  findings: MalwareBlobFinding[]
  scannedBlobs: number
  scannedBytes: number
  /** True when a limit stopped the scan short, or when it failed (below). */
  truncated: boolean
  /**
   * True when the scan could not finish for a reason other than a stated
   * limit: git failed or timed out, no process slot was free, the deadline
   * passed, or the output was not what was asked for. The gate treats this as
   * the repository's malware policy treats a finding, because a scan that did
   * not run has not shown the push is clean.
   */
  failed?: boolean
}

/**
 * Scan every new blob introduced by a ref update (including binary files) for
 * malware directly out of git's quarantine object directory.
 *
 * Uses `git rev-list --objects` to enumerate new objects and a single binary
 * `git cat-file --batch` stream to read raw blob bytes without per-file forks
 * or UTF-8 mangling.
 */
export async function scanMalwareUpdate(
  repositoryPath: string,
  before: string,
  after: string,
  options: {
    quarantine?: QuarantineEnv
    excludeRefs?: readonly string[]
    scanner?: MalwareScanner
    blobLimit?: number
    maxBlobBytes?: number
    totalByteLimit?: number
    repositoryId?: number | null
    /** `performance.now()` by which the scan must be done, or it fails. */
    deadline?: number
  } = {},
): Promise<MalwareScanResult> {
  if (!isFullSha(after))
    return { findings: [], scannedBlobs: 0, scannedBytes: 0, truncated: false }

  const blobLimit = options.blobLimit ?? MALWARE_BLOB_LIMIT
  const maxBlobBytes = options.maxBlobBytes ?? MALWARE_MAX_BLOB_BYTES
  const totalByteLimit = options.totalByteLimit ?? MALWARE_TOTAL_BYTE_LIMIT

  const revArgs = [
    'rev-list',
    // One past the limit, for the same reason as `scanUpdate`: at exactly the
    // limit, the blobs of every older commit were never listed and the result
    // still said it was complete.
    `--max-count=${SCAN_COMMIT_LIMIT + 1}`,
    // With object names, so a finding names the file rather than a hash.
    '--objects',
  ]

  let input: string | undefined
  if (isFullSha(before) && before !== ZERO_SHA) {
    revArgs.push(`${before}..${after}`)
  }
  else {
    revArgs.push('--stdin')
    input = [after, ...(options.excludeRefs ?? []).map(ref => `^${ref}`)].join('\n')
  }

  const env = options.quarantine as Record<string, string> | undefined
  const incomplete = (scannedBlobs = 0, scannedBytes = 0, findings: MalwareBlobFinding[] = []): MalwareScanResult =>
    ({ findings, scannedBlobs, scannedBytes, truncated: true, failed: true })
  const deadline = options.deadline
  const expired = () => deadline !== undefined && performance.now() >= deadline

  const listResult = await runGit(repositoryPath, revArgs, {
    timeoutMs: remainingMs(deadline, 20_000),
    deadline,
    input,
    maxBytes: 2 * 1024 * 1024,
    priority: 'background',
    env,
  })

  // A list that could not be read is a scan that did not happen. It used to
  // come back as "no findings, complete", which is the answer a clean push
  // gets.
  if (!listResult.ok)
    return incomplete()

  const candidates = new Map<string, string>()
  let truncated = listResult.truncated === true
  let commits = 0
  for (const rawLine of listResult.stdout.split('\n')) {
    // A commit is printed bare, a tree or blob with its path after a space.
    if (rawLine.length === 40 && isFullSha(rawLine)) {
      commits += 1
      continue
    }
    if (rawLine.length < 42)
      continue
    const space = rawLine.indexOf(' ')
    if (space !== 40)
      continue
    const oid = rawLine.slice(0, 40)
    const filePath = rawLine.slice(41)
    if (!filePath || !isFullSha(oid) || candidates.has(oid))
      continue
    candidates.set(oid, filePath)
    if (candidates.size >= blobLimit) {
      truncated = true
      break
    }
  }

  if (commits > SCAN_COMMIT_LIMIT)
    truncated = true

  if (candidates.size === 0)
    return { findings: [], scannedBlobs: 0, scannedBytes: 0, truncated }

  /*
   * Sizes first, bytes second.
   *
   * The old shape asked `cat-file --batch` for every candidate and read the
   * whole answer into memory before looking at a single size, so the per-blob
   * and total budgets were checked against bytes already held: a push of five
   * hundred large blobs put gigabytes into this process to discover that it
   * was over a 64 MiB budget. `--batch-check` answers with sizes alone, the
   * budgets pick the blobs, and only those are read.
   */
  if (expired())
    return incomplete()

  const checked = await runGit(repositoryPath, ['cat-file', '--batch-check'], {
    timeoutMs: remainingMs(deadline, 20_000),
    deadline,
    input: `${[...candidates.keys()].join('\n')}\n`,
    maxBytes: 1024 * 1024,
    priority: 'background',
    env,
  })

  if (!checked.ok || checked.truncated)
    return incomplete()

  const selected: Array<{ oid: string, size: number }> = []
  let plannedBytes = 0
  for (const line of checked.stdout.split('\n')) {
    const [oid, objType, sizeText] = line.split(' ')
    if (!oid || objType !== 'blob' || sizeText === undefined)
      continue

    const size = Number.parseInt(sizeText, 10)
    if (!Number.isSafeInteger(size) || size < 0)
      continue

    if (size > maxBlobBytes) {
      truncated = true
      continue
    }
    if (plannedBytes + size > totalByteLimit) {
      truncated = true
      break
    }

    plannedBytes += size
    selected.push({ oid, size })
  }

  if (selected.length === 0)
    return { findings: [], scannedBlobs: 0, scannedBytes: 0, truncated }

  if (expired())
    return incomplete()

  const raw = await readBatch(repositoryPath, selected, env, remainingMs(deadline, MALWARE_READ_TIMEOUT_MS))
  if (!raw)
    return incomplete()

  const findings: MalwareBlobFinding[] = []
  let scannedBlobs = 0
  let scannedBytes = 0
  let pos = 0

  for (const { oid, size } of selected) {
    // The scanner can be a socket to another process, and every blob is a
    // round trip; past the deadline what is left is unscanned, not clean.
    if (expired())
      return incomplete(scannedBlobs, scannedBytes, findings)

    // `<oid> blob <size>\n<bytes>\n`, in the order asked, sizes as checked.
    const nl = raw.indexOf(0x0A, pos)
    if (nl === -1)
      return incomplete(scannedBlobs, scannedBytes, findings)

    const header = raw.subarray(pos, nl).toString('utf8')
    pos = nl + 1

    if (header !== `${oid} blob ${size}` || pos + size > raw.length)
      return incomplete(scannedBlobs, scannedBytes, findings)

    const body = raw.subarray(pos, pos + size)
    pos += size + 1

    const filePath = candidates.get(oid) ?? oid
    scannedBlobs++
    scannedBytes += size

    const verdict = await scanMalwareBytes(
      body,
      { surface: 'git-push', name: filePath, oid, repositoryId: options.repositoryId ?? null },
      options.scanner,
    )
    if (!verdict.clean) {
      findings.push({
        oid,
        path: filePath,
        signature: verdict.signature,
        reason: verdict.reason,
      })
    }
  }

  return { findings, scannedBlobs, scannedBytes, truncated }
}

/** How long reading the selected blobs may take before the scan is called incomplete. */
const MALWARE_READ_TIMEOUT_MS = 20_000

/**
 * Read exactly the blobs the budget selected, or null.
 *
 * Through `spawnGitLimited`, so it holds a `background` slot and gets the same
 * environment every other git child does - the bare `Bun.spawn` it replaces
 * had neither, so a push storm could start any number of these and each one
 * read the server account's git config. The answer's length is known before
 * the first byte (the sizes came from `--batch-check`), so it is read into
 * one buffer of that size and anything past it is a failure, not more memory.
 *
 * Null means the scan did not complete - saturation, a timeout, git failing,
 * output that was not what was asked for - and the caller reports it as
 * truncated so the incomplete-scan policy decides, rather than the old
 * `findings: []` which read as a clean push.
 */
async function readBatch(
  repositoryPath: string,
  selected: ReadonlyArray<{ oid: string, size: number }>,
  env: Record<string, string> | undefined,
  timeoutMs = MALWARE_READ_TIMEOUT_MS,
): Promise<Buffer | null> {
  const expected = selected.reduce((total, { oid, size }) => total + Buffer.byteLength(`${oid} blob ${size}\n`) + size + 1, 0)

  const child = await spawnGitLimited('background', repositoryPath, ['cat-file', '--batch'], env ?? {})
  if (!child)
    return null

  return await new Promise<Buffer | null>((resolvePromise) => {
    const buffer = Buffer.allocUnsafe(expected)
    let filled = 0
    let failed = false

    const fail = () => {
      if (failed)
        return
      failed = true
      killGitTree(child)
    }

    const timer = setTimeout(fail, timeoutMs)

    // Read and dropped: a pipe nobody drains fills, and git blocks on it.
    child.stderr.resume()

    child.stdout.on('data', (chunk: Buffer) => {
      if (failed)
        return
      if (filled + chunk.length > expected) {
        fail()
        return
      }
      chunk.copy(buffer, filled)
      filled += chunk.length
    })

    child.on('error', () => {
      clearTimeout(timer)
      failed = true
      resolvePromise(null)
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      resolvePromise(!failed && code === 0 && filled === expected ? buffer : null)
    })

    child.stdin.end(`${selected.map(({ oid }) => oid).join('\n')}\n`)
  })
}

export function malwareReportLines(findings: readonly MalwareBlobFinding[], truncated = false): string[] {
  const lines: string[] = []
  for (const finding of findings.slice(0, REPORT_LIMIT))
    lines.push(`  ${finding.path}  malware detected: ${finding.signature}`)
  if (findings.length > REPORT_LIMIT)
    lines.push(`  ...and ${findings.length - REPORT_LIMIT} more`)
  if (truncated)
    lines.push('  (some large blobs were skipped due to push scan limits)')
  return lines
}
