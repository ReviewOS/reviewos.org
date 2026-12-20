/**
 * Ticking a task list item from the rendered issue.
 *
 * The rendered HTML is not the document; the markdown source is. So a checkbox
 * in the browser sends "item N changed to checked" and the source is edited
 * here, character for character, leaving everything else exactly as it was.
 *
 * That last part is the whole job. Round-tripping through a markdown parser
 * would reformat somebody's carefully spaced list, and a regex replace over the
 * whole body would tick the wrong box the moment two items share a line prefix.
 * This finds the Nth item and rewrites the one character between its brackets.
 *
 * **Which item is the Nth is the parser's answer, not this file's.** It used to
 * be a line scanner's, and the scanner and the renderer disagreed: a task in a
 * blockquote was a checkbox on the page and invisible here, a `- [ ]` inside an
 * indented code block or an HTML block was counted here and was text on the
 * page, and the renderer numbered nested items innermost first. Every one of
 * those shifted the indexes after it, so ticking one box ticked another. Now
 * both sides ask the same parser (`./parser.ts`) about the same text.
 */

import { PARSER_OPTIONS, withoutMarkerCharacters } from './parser'

/** A task list item, in source order, as the renderer numbers them. */
export interface TaskItem {
  /** Zero-based, matching the index the rendered checkbox carries. */
  index: number
  /**
   * Zero-based line the item is on, or -1 when the parser saw a task item this
   * file could not place on a line. Such an item still takes its index, so the
   * ones after it keep theirs, and it is refused rather than guessed at.
   */
  line: number
  /** Column of the character between the brackets, on that line. */
  column: number
  checked: boolean
  /** The text after the checkbox, trimmed. */
  label: string
}

/**
 * A line that could open a task item: any nesting of blockquote markers and
 * list markers, then `[ ]` or `[x]`, then whitespace or the end of the line.
 *
 * Deliberately generous. It does not decide what is a task - the parser does -
 * it only finds every place one *could* be, so the parser's answer can be
 * pinned to a line. A candidate the parser rejects (inside a code block, an
 * HTML block, a paragraph continuation) simply never comes back.
 *
 * A scan rather than a regex because the prefix nests arbitrarily (`> - > 1.`)
 * and a regex with nested quantifiers over that is a backtracking hazard on a
 * long line.
 */
function candidate(line: string): { column: number, insertAt: number, needsSpace: boolean } | null {
  let cursor = 0
  let sawListMarker = false

  for (;;) {
    while (line[cursor] === ' ' || line[cursor] === '\t')
      cursor += 1

    if (line[cursor] === '>') {
      cursor += 1
      sawListMarker = false
      continue
    }

    const character = line[cursor]
    const bullet = character === '-' || character === '*' || character === '+'
    let after = bullet ? cursor + 1 : cursor

    if (!bullet) {
      let digits = 0
      while (digits < 9 && /\d/.test(line[after] ?? '')) {
        after += 1
        digits += 1
      }

      if (digits === 0 || (line[after] !== '.' && line[after] !== ')'))
        break

      after += 1
    }

    // A list marker is followed by whitespace, or it is not a list marker.
    if (line[after] !== ' ' && line[after] !== '\t')
      break

    cursor = after
    sawListMarker = true
    while (line[cursor] === ' ' || line[cursor] === '\t')
      cursor += 1

    if (line[cursor] === '[')
      break
  }

  if (!sawListMarker || line[cursor] !== '[')
    return null

  const state = line[cursor + 1]
  if ((state !== ' ' && state !== 'x' && state !== 'X') || line[cursor + 2] !== ']')
    return null

  // `- [ ]` with nothing after it is still a task to the parser, so it is a
  // candidate; the marker goes after a space it is given.
  const following = line[cursor + 3]
  if (following === undefined || following === '\r')
    return { column: cursor + 1, insertAt: cursor + 3, needsSpace: true }

  // `- [x]foo` is a list item whose text starts with a bracket, not a task.
  if (!/\s/.test(following))
    return null

  return { column: cursor + 1, insertAt: cursor + 4, needsSpace: false }
}

/**
 * The stand-ins this file threads through the parser, keyed by a nonce.
 *
 * A candidate line's marker is placed where the item's text starts; an item's
 * marker records which candidate it is (-1 for none) and its state. The marker
 * characters are stripped from the source, but the parser decodes entities in
 * text, so `&#7;` arrives as the character itself and a body could write a
 * whole marker that way. A fresh nonce per call is what a body cannot write.
 */
function markers() {
  const nonce = crypto.randomUUID().replaceAll('-', '')

  return {
    candidate: (which: number) => `\u0005${nonce}:${which}\u0006`,
    item: (which: number, checked: boolean) => `\u0007${nonce}:${which}:${checked ? 1 : 0}\u0008`,
    findCandidate: new RegExp(`\u0005${nonce}:(\\d+)\u0006`),
    allCandidates: new RegExp(`\u0005${nonce}:\\d+\u0006`, 'g'),
    allItems: new RegExp(`\u0007${nonce}:(-?\\d+):([01])\u0008`, 'g'),
  }
}

/**
 * Every task item in a body, in the order the renderer emits them.
 *
 * The order is the contract: the browser sends an index, and it has to mean the
 * same item on both sides. So this does not decide what a task item is. It asks
 * the parser the renderer uses, over the same text the renderer parses, and
 * numbers the answers the way the renderer does: by where their checkboxes
 * land in the finished document.
 *
 * To learn which line each answer came from, every line that could hold a task
 * is tagged with a marker the parser carries through as text. An item's own
 * marker is the first one in its content, because its content starts where the
 * marker was put, and the markers of items nested inside it have already been
 * taken out by the time it is seen.
 */
export function taskItems(source: string): TaskItem[] {
  const original = source.split('\n')
  const lines = withoutMarkerCharacters(source).split('\n')
  const marker = markers()
  const found: Array<{ line: number, column: number, insertAt: number }> = []

  const marked = lines.map((line, number) => {
    const at = candidate(line)
    if (!at)
      return line

    // Positions are taken from the original line, because that is the one that
    // gets edited. The two differ only when the line holds a control character
    // below tab, which nobody types; such a line is not offered for ticking.
    const edited = candidate(original[number] ?? '')
    const tag = marker.candidate(found.length)
    found.push(edited
      ? { line: number, column: edited.column, insertAt: edited.insertAt }
      : { line: -1, column: -1, insertAt: -1 })

    return `${line.slice(0, at.insertAt)}${at.needsSpace ? ' ' : ''}${tag}${line.slice(at.insertAt)}`
  }).join('\n')

  if (found.length === 0)
    return []

  const output = Bun.markdown.render(marked, {
    text: (text: string) => text,
    listItem: (children: string, meta: { checked?: boolean }) => {
      if (typeof meta.checked !== 'boolean')
        return children

      const own = marker.findCandidate.exec(children)
      const which = own ? Number(own[1]) : -1
      const rest = own ? children.replace(marker.findCandidate, '') : children

      return `${marker.item(which, meta.checked)}${rest}`
    },
  } as any, PARSER_OPTIONS as any)

  const items: TaskItem[] = []
  for (const match of String(output).matchAll(marker.allItems)) {
    const place = found[Number(match[1])]
    const placed = place !== undefined && place.line >= 0

    items.push({
      index: items.length,
      line: placed ? place.line : -1,
      column: placed ? place.column : -1,
      checked: match[2] === '1',
      label: placed ? original[place.line]!.slice(place.insertAt).replace(marker.allCandidates, '').trim() : '',
    })
  }

  return items
}

export type ToggleResult =
  | { ok: true, source: string, changed: boolean }
  | { ok: false, error: string }

/**
 * Set one item's state, by index.
 *
 * Refuses an index it cannot find rather than doing nothing quietly: a stale
 * page ticking item 4 of a list that now has three is a person about to think
 * they changed something.
 *
 * `expected` guards the same staleness from the other direction. Two people on
 * the same issue, one ticking and one unticking, should not have the second
 * write silently undo a state the second person never saw - so the caller sends
 * what it believed the item was, and a mismatch is reported rather than
 * overwritten.
 */
export function toggleTask(source: string, index: number, checked: boolean, expected?: boolean): ToggleResult {
  if (!Number.isInteger(index) || index < 0)
    return { ok: false, error: 'That is not a task' }

  const items = taskItems(source)
  const item = items[index]

  if (!item)
    return { ok: false, error: 'That task is no longer in this text' }

  if (expected !== undefined && item.checked !== expected)
    return { ok: false, error: 'Somebody else changed that task first' }

  if (item.checked === checked)
    return { ok: true, source, changed: false }

  if (item.line < 0)
    return { ok: false, error: 'That task cannot be ticked from here' }

  const lines = source.split('\n')
  const line = lines[item.line]!

  // One character, the one between the brackets, so the marker, the
  // indentation and the spacing are all exactly what the author typed.
  lines[item.line] = `${line.slice(0, item.column)}${checked ? 'x' : ' '}${line.slice(item.column + 1)}`

  return { ok: true, source: lines.join('\n'), changed: true }
}
