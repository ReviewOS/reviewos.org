/**
 * Coverage, from a CI upload to a mark in the diff.
 *
 * The report changes the question a reviewer asks about a changed line from
 * "does this look right" to "what happens when this is wrong" - which is the
 * more useful question, and one only worth raising on lines the tests
 * genuinely never execute. So the rule everywhere here is honesty by
 * absence: no report, a corrupt row, a file the report does not mention -
 * all render nothing. A marker that defaults to "covered" would be the diff
 * lying about the one thing this exists to say.
 */

/**
 * Parse an lcov report into per-file line coverage.
 *
 * lcov because it is the lingua franca every coverage tool can emit. Only
 * three record types matter - `SF:` opens a file, `DA:<line>,<hits>` counts
 * one line, `end_of_record` closes - and everything else (function and
 * branch records, checksums) is deliberately skipped rather than validated:
 * the report is CI's word for it either way.
 */
export function parseLcov(text: string): Map<string, { covered: number[], uncovered: number[] }> {
  const files = new Map<string, { covered: number[], uncovered: number[] }>()

  let current: { covered: number[], uncovered: number[] } | null = null

  for (const raw of text.split('\n')) {
    const line = raw.trim()

    if (line.startsWith('SF:')) {
      const path = line.slice(3).trim().replace(/^\.\//, '')
      current = files.get(path) ?? { covered: [], uncovered: [] }
      files.set(path, current)
      continue
    }

    if (line === 'end_of_record') {
      current = null
      continue
    }

    if (current && line.startsWith('DA:')) {
      const [numberPart, hitsPart] = line.slice(3).split(',')
      const lineNumber = Number(numberPart)
      const hits = Number(hitsPart)

      if (!Number.isInteger(lineNumber) || lineNumber <= 0 || !Number.isFinite(hits))
        continue

      if (hits > 0)
        current.covered.push(lineNumber)
      else
        current.uncovered.push(lineNumber)
    }
  }

  return files
}

/**
 * Line numbers as runs, the way they are stored.
 *
 * A JSON list where a run of consecutive lines is a `[first, last]` pair and a
 * line on its own stays a number: `[[1,200],305,[310,312]]`. A plain list of
 * numbers - the format rows were written in before - is therefore already a
 * valid value, and reads back unchanged.
 *
 * Stored as runs because a list of every line overflowed MySQL's 64 KB `text`
 * column for any file past about ten thousand measured lines, and such an
 * upload was refused. Coverage is runs by nature - a function is covered or it
 * is not - so this is the same data in a fraction of the bytes, with no change
 * to the column.
 */
export function encodeLineRanges(lines: Iterable<number>): string {
  const sorted = [...new Set([...lines].filter(Number.isInteger))].sort((left, right) => left - right)
  const runs: Array<number | [number, number]> = []

  for (let index = 0; index < sorted.length;) {
    const first = sorted[index]!
    let last = first

    while (index + 1 < sorted.length && sorted[index + 1] === last + 1)
      last = sorted[++index]!

    runs.push(last === first ? first : [first, last])
    index++
  }

  return JSON.stringify(runs)
}

/**
 * The most lines one stored value may expand to.
 *
 * A run is two numbers whatever its length, so a row written by hand, or by a
 * future bug, could ask for a billion-line set. A real file is nowhere near
 * this; a value past it is treated as unreadable, which renders as no data.
 */
export const MAX_DECODED_LINES = 2_000_000

/** The lines a stored value names, in either format, or null when it is not one. */
export function decodeLineRanges(stored: unknown): Set<number> | null {
  let parsed: unknown

  try {
    parsed = JSON.parse(String(stored ?? '[]'))
  }
  catch {
    return null
  }

  if (!Array.isArray(parsed))
    return null

  const lines = new Set<number>()

  for (const entry of parsed) {
    const [first, last] = Array.isArray(entry) ? [Number(entry[0]), Number(entry[1])] : [Number(entry), Number(entry)]

    if (!Number.isInteger(first) || !Number.isInteger(last) || last < first)
      return null

    if (lines.size + (last - first + 1) > MAX_DECODED_LINES)
      return null

    for (let line = first; line <= last; line++)
      lines.add(line)
  }

  return lines
}

/**
 * The uncovered lines for every file of one commit, from storage.
 *
 * Keyed by commit rather than by pull request, so one report serves every
 * pull request whose head is that commit. A row that cannot be read renders
 * as no data, never as "covered".
 */
export async function loadCoverage(repositoryId: number, commitSha: string): Promise<Map<string, Set<number>>> {
  const uncoveredByPath = new Map<string, Set<number>>()

  if (!repositoryId || !/^[0-9a-f]{40}$/.test(commitSha))
    return uncoveredByPath

  try {
    const rows = await db
      .selectFrom('coverage_files')
      .select(['path', 'uncovered_lines'])
      .where('repository_id', '=', repositoryId)
      .where('commit_sha', '=', commitSha)
      .execute()

    for (const row of rows) {
      // A corrupt row is no data, not "covered".
      const uncovered = decodeLineRanges(row.uncovered_lines)
      if (uncovered)
        uncoveredByPath.set(String(row.path), uncovered)
    }
  }
  catch {
    // No table yet, or a read failure: the diff renders without markers.
  }

  return uncoveredByPath
}
