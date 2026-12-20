/**
 * The markdown parser as this codebase configures it.
 *
 * Shared by the renderer and by the task list toggler, because the two have to
 * agree about what the document *is*. The toggler is handed an index the
 * renderer printed on a checkbox, and an index only means the same item on both
 * sides if both sides read the same tree. A second, hand-written reading of the
 * text (a line scanner) disagreed with this one about blockquotes, indented
 * code and HTML blocks, and every disagreement ticked the wrong box.
 */

/**
 * Parser options.
 *
 * Raw HTML is left enabled, which sounds like the dangerous choice and is the
 * safe one here. md4c does not emit raw HTML as markup: it splits a run at
 * every tag boundary and hands each tag to the `text` callback as its own run,
 * so a tag reaches the renderer as a *string* that nothing has decided about
 * yet. `createHtmlWriter` is what decides, and disabling the parser options
 * would only mean the same strings arrived glued to their neighbours and
 * unlabelled.
 *
 * The rest is GitHub-flavoured markdown as people expect to write it.
 */
export const PARSER_OPTIONS = {
  noHtmlBlocks: false,
  noHtmlSpans: false,
  tables: true,
  strikethrough: true,
  tasklists: true,
  autolinks: true,
  headings: { ids: true },
} as const

/**
 * The characters the renderer and the toggler use as in-band markers.
 *
 * NUL is dropped because browsers treat it inconsistently inside markup; the
 * rest because a body containing one could forge a marker. Control characters
 * below tab, so nothing anybody types on purpose is lost.
 */
const MARKER_CHARACTERS = /[\u0000-\u0008]/g

/** The source as the parser is shown it, with every marker character removed. */
export function withoutMarkerCharacters(source: string): string {
  return source.replace(MARKER_CHARACTERS, '')
}
