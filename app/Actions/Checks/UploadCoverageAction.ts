import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { authorizeRepository } from '../Repo/authorize'
import { isUniqueViolation } from '../Support/unique'
import { encodeLineRanges, parseLcov } from './coverage'

/**
 * CI uploads a coverage report, keyed to the commit it measured.
 *
 * lcov, because it is the format every coverage tool can emit. Keyed by
 * commit rather than by pull request for the same reason check runs are: one
 * report serves every pull request whose head is that commit, and a
 * force-push naturally orphans the old report instead of mislabeling new
 * code with it.
 *
 * `check:report`, the reporter's own ability: reporting facts about a commit
 * is a write, and it is deliberately not the permission to push code.
 *
 * An upload replaces the commit's previous report whole. Coverage is a
 * statement about one test run; merging two runs' opinions line by line
 * would produce a report no run ever made.
 */
export const MAX_REPORT_BYTES = 10 * 1024 * 1024

/** The longest path kept: PATH_MAX, which no file in a commit exceeds. */
const MAX_PATH_LENGTH = 4096

/** The most a `text` column holds on MySQL, in bytes. */
const LINES_BYTES = 65_535

/** Rows per insert. One statement per file was a round trip per file. */
const INSERT_BATCH = 200

export default new Action({
  name: 'UploadCoverage',
  description: 'Store a coverage report for a commit',
  method: 'POST',

  /*
   * Declared here so the reference lists them and the validator enforces them
   * from the same object. The body may also arrive as raw lcov with a content
   * type to match, which is what every coverage tool emits - so `lcov` is
   * optional here and the handler decides between the two.
   */
  validations: {
    owner: { rule: schema.string().required() },
    repo: { rule: schema.string() },
    repository: { rule: schema.string() },
    sha: { rule: schema.string().required() },
    lcov: { rule: schema.string() },
  },

  responses: {
    201: { description: 'The report, as this instance now holds it: the commit and the per-file coverage it will show in a diff.' },
    401: { description: 'Unauthenticated.' },
    403: { description: 'Reporting coverage needs the `checks` scope on a token that can reach this repository.' },
    413: { description: 'The report is larger than this instance accepts, or one file in it measures more lines than it stores for a file. A coverage file that big is usually a whole monorepo reported as one.' },
    422: { description: 'A full commit sha is required, and the body has to read as lcov. A truncated upload fails here rather than becoming a diff with no coverage.' },
    404: { description: 'No such repository, or none this caller may see.' },
  },

  async handle(request: RequestInstance) {
    const auth = await authorizeRepository(request, 'check:report')
    if (!auth.ok)
      return response.json({ error: auth.error }, auth.status)

    const { repository } = auth.context

    const sha = String(request.get('sha') ?? '').trim()
    if (!/^[0-9a-f]{40}$/.test(sha))
      return response.json({ error: 'A full commit sha is required' }, 422)

    // A multipart file when CI sends one, the raw body otherwise - curl
    // pipes lcov straight in either way.
    const file = request.file?.('file')
    const text = file
      ? await file.text()
      : String(request.get('lcov') ?? '')

    if (!text.trim())
      return response.json({ error: 'An lcov report is required' }, 422)

    if (text.length > MAX_REPORT_BYTES)
      return response.json({ error: 'That report is too large' }, 413)

    const parsed = parseLcov(text)
    if (parsed.size === 0)
      return response.json({ error: 'That does not read as lcov' }, 422)

    const rows = [...parsed]
      // A path no filesystem allows is not a file in this commit.
      .filter(([path]) => path.length <= MAX_PATH_LENGTH)
      .map(([path, lines]) => ({
        repository_id: Number(repository.id),
        commit_sha: sha,
        path,
        // As runs, which is what lets a long file fit the column at all.
        uncovered_lines: encodeLineRanges(lines.uncovered),
        covered_lines: encodeLineRanges(lines.covered),
      }))

    /*
     * Each file's line lists live in a `text` column, which MySQL caps at 64 KB.
     * Stored as runs, a real file fits easily; one that still does not - tens
     * of thousands of lines alternating covered and not - used to fail the
     * insert as a 500 a CI system retries forever. Said instead, with the
     * file, before anything is replaced.
     */
    const oversized = rows.find(row => Buffer.byteLength(row.covered_lines) > LINES_BYTES || Buffer.byteLength(row.uncovered_lines) > LINES_BYTES)
    if (oversized)
      return response.json({ error: `${oversized.path} reports more lines than this instance stores for one file` }, 413)

    /*
     * Replace, never accumulate, and as one unit.
     *
     * The delete and the inserts used to be separate statements, so an upload
     * that failed halfway - a dropped connection, one file's line list too long
     * for its column - left the commit holding part of a report: some files
     * with coverage and the rest showing none, which in a diff reads as code
     * nobody tested. In a transaction it is the old report or the new one.
     *
     * Two uploads for one commit at once: the second either waits for the
     * first's rows or collides with them on the unique index once they commit.
     * A collision is tried once more, which then deletes what the first wrote
     * and replaces it - the later upload wins whole, as it would have in order.
     */
    const replace = async () => {
      await db.transaction(async (handle: unknown) => {
        const tx: any = handle

        await tx
          .deleteFrom('coverage_files')
          .where('repository_id', '=', Number(repository.id))
          .where('commit_sha', '=', sha)
          .execute()

        for (let at = 0; at < rows.length; at += INSERT_BATCH)
          await tx.insertInto('coverage_files').values(rows.slice(at, at + INSERT_BATCH)).execute()
      })
    }

    try {
      await replace()
    }
    catch (error) {
      if (!isUniqueViolation(error))
        throw error

      await replace()
    }

    return response.json({ sha, files: rows.length }, 201)
  },
})
