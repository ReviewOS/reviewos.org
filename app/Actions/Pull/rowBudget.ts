/**
 * How many diff rows one server-rendered page draws.
 *
 * The byte budget in `load.ts` bounds the patch that is read. It does not bound
 * the page: every row is several hundred bytes of markup, so 1.3 MB of patch
 * came out as 20 MB of HTML, and the process that builds it answers nobody else
 * meanwhile. Past this many rows a file keeps its header and says where to read
 * it, so the page still lists the whole change and its totals stay true.
 *
 * Decided from the parse, before anything is highlighted or drawn, because the
 * drawing is the cost being avoided.
 */

import type { DiffFile } from './diff'
import { escapeHtml, renderDiffHeader } from './shell'

/** Rows one page draws, unless the instance says otherwise. */
export const DEFAULT_SSR_DIFF_ROW_LIMIT = 10_000

export function ssrDiffRowLimit(configured: string | undefined = process.env.SSR_DIFF_ROW_LIMIT): number {
  const rows = Number(configured)

  // As with the byte budget: garbage falls back to the default, not to zero.
  return Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : DEFAULT_SSR_DIFF_ROW_LIMIT
}

/** Rows a file draws: its lines, and a separator for each hunk. */
export function diffRowCount(file: Pick<DiffFile, 'hunks'>): number {
  return file.hunks.reduce((rows, hunk) => rows + hunk.lines.length + 1, 0)
}

/**
 * Which of these files the page does not draw, by position.
 *
 * In order, taking each file that still fits. A lockfile too big for the page
 * is passed over without costing the source files after it their place.
 */
export function filesPastRowLimit(files: readonly Pick<DiffFile, 'hunks'>[], limit: number = ssrDiffRowLimit()): Set<number> {
  const past = new Set<number>()
  let drawn = 0

  for (const [index, file] of files.entries()) {
    const rows = diffRowCount(file)
    if (drawn + rows > limit)
      past.add(index)
    else
      drawn += rows
  }

  return past
}

export interface UndrawnFileOptions {
  /** The streamed review screen, which handles any size. */
  reviewUrl: string
  /** This file on its own page. Offered only when the file fits on one. */
  fileUrl?: string
  /** Review threads on the file, which a reader must not miss for its being undrawn. */
  threads?: number
  limit?: number
}

/** A file the page does not draw: its header, its size, and where to read it. */
export function renderUndrawnFile(file: DiffFile, options: UndrawnFileOptions): string {
  const rows = diffRowCount(file)
  const threads = options.threads ?? 0
  const alone = options.fileUrl && rows <= (options.limit ?? ssrDiffRowLimit())
    ? `<a href="${escapeHtml(options.fileUrl)}">Open this file on its own</a> or in the `
    : 'Open it in the '

  return `<section class="diff-file panel" id="file-${escapeHtml(file.path)}">`
    + renderDiffHeader(file)
    + `<div id="body-${escapeHtml(file.path)}" class="diff-body">`
    + `<p class="diff-note muted">Not shown here, because this page has reached its size limit. `
    + (threads > 0 ? `It has ${threads} review ${threads === 1 ? 'thread' : 'threads'}. ` : '')
    + `${alone}<a href="${escapeHtml(options.reviewUrl)}">review screen</a>, which handles any size.</p>`
    + `</div></section>`
}
