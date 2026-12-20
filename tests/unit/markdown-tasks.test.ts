/**
 * Ticking a task list item edits the markdown source, not the rendered HTML.
 *
 * The property every test here is really checking is that nothing else in the
 * body moves. A body is somebody's writing; ticking a box is not permission to
 * reformat it.
 */

import { describe, expect, test } from 'bun:test'
import { renderMarkdown } from '../../app/Actions/Markdown/render'
import { taskItems, toggleTask } from '../../app/Actions/Markdown/tasks'

const LIST = [
  'Before the list.',
  '',
  '- [ ] first',
  '- [x] second',
  '* [ ] third',
  '+ [X] fourth',
  '1. [ ] fifth',
  '',
  'After the list.',
].join('\n')

describe('taskItems', () => {
  test('finds every marker style, in source order', () => {
    expect(taskItems(LIST).map(item => item.label)).toEqual(['first', 'second', 'third', 'fourth', 'fifth'])
  })

  test('reads the state, upper or lower case', () => {
    expect(taskItems(LIST).map(item => item.checked)).toEqual([false, true, false, true, false])
  })

  test('numbers them from zero, matching what the rendered checkbox carries', () => {
    expect(taskItems(LIST).map(item => item.index)).toEqual([0, 1, 2, 3, 4])
  })

  test('finds nested items too', () => {
    const source = '- [ ] outer\n  - [x] inner'

    expect(taskItems(source).map(item => item.label)).toEqual(['outer', 'inner'])
  })

  /** `- [x]foo` is a list item starting with a bracket, not a task. */
  test('needs the space after the bracket', () => {
    expect(taskItems('- [x]not a task')).toEqual([])
  })

  test('is not fooled by a bracket in ordinary text', () => {
    expect(taskItems('- see [x] in the table\n- [ ] real')).toHaveLength(1)
  })

  /**
   * The renderer does not turn a fenced example into checkboxes, so neither
   * does this - otherwise the indices disagree and ticking one box moves
   * another.
   */
  test('skips items inside a fence', () => {
    const source = '- [ ] real\n\n```\n- [ ] example\n- [x] example\n```\n\n- [ ] also real'

    expect(taskItems(source).map(item => item.label)).toEqual(['real', 'also real'])
  })

  test('finds nothing in a body with no list', () => {
    expect(taskItems('Just prose.')).toEqual([])
    expect(taskItems('')).toEqual([])
  })
})

describe('toggleTask', () => {
  test('ticks the item asked for and nothing else', () => {
    const result = toggleTask(LIST, 0, true)

    expect(result.ok && result.changed).toBe(true)
    expect(result.ok && result.source.split('\n')[2]).toBe('- [x] first')
    // Every other line survives untouched.
    expect(result.ok && result.source.split('\n').filter((_, i) => i !== 2))
      .toEqual(LIST.split('\n').filter((_, i) => i !== 2))
  })

  test('unticks', () => {
    const result = toggleTask(LIST, 1, false)

    expect(result.ok && result.source.split('\n')[3]).toBe('- [x] second'.replace('x', ' '))
  })

  test('keeps the marker, the indentation and the spacing exactly', () => {
    const source = '   *   [ ]   spaced out'
    const result = toggleTask(source, 0, true)

    expect(result.ok && result.source).toBe('   *   [x]   spaced out')
  })

  test('keeps an ordered marker', () => {
    const result = toggleTask('1. [ ] one', 0, true)

    expect(result.ok && result.source).toBe('1. [x] one')
  })

  test('leaves the body alone when the state already matches', () => {
    const result = toggleTask(LIST, 1, true)

    expect(result.ok && result.changed).toBe(false)
    expect(result.ok && result.source).toBe(LIST)
  })

  /** A stale page ticking item 4 of a three-item list should hear about it. */
  test('refuses an index that is not there', () => {
    expect(toggleTask(LIST, 99, true)).toEqual({ ok: false, error: 'That task is no longer in this text' })
    expect(toggleTask(LIST, -1, true).ok).toBe(false)
    expect(toggleTask(LIST, 1.5, true).ok).toBe(false)
  })

  /**
   * Two people on one issue: without this, the second write silently undoes a
   * state the second person never saw.
   */
  test('refuses when the item is not in the state the caller last saw', () => {
    expect(toggleTask(LIST, 1, false, false)).toEqual({ ok: false, error: 'Somebody else changed that task first' })
  })

  test('proceeds when the expected state matches', () => {
    expect(toggleTask(LIST, 1, false, true).ok).toBe(true)
  })

  test('indexes past a fence the same way the renderer does', () => {
    const source = '- [ ] real\n\n```\n- [ ] example\n```\n\n- [ ] also real'
    const result = toggleTask(source, 1, true)

    expect(result.ok && result.source).toContain('- [x] also real')
    expect(result.ok && result.source).toContain('- [ ] example')
  })
})

/**
 * The renderer and the toggler have to agree on which item is which, because
 * the index on a rendered checkbox is what comes back to `toggleTask`. These are
 * the shapes they used to disagree about, each one shifting every index after
 * it: ticking a box ticked a different one.
 */
describe('agreeing with the renderer', () => {
  /** The label each rendered checkbox sits in front of, by its index. */
  function rendered(source: string): Array<{ index: number, text: string }> {
    const html = renderMarkdown(source, { taskForm: { action: '/toggle', fields: {} } })
    const found: Array<{ index: number, text: string }> = []

    for (const match of html.matchAll(/name="index" value="(\d+)"[\s\S]*?<\/form>([^<]*)/g))
      found.push({ index: Number(match[1]), text: match[2]!.trim() })

    return found
  }

  function agree(source: string): void {
    const fromSource = taskItems(source).map(item => ({ index: item.index, text: item.label }))

    expect(fromSource).toEqual(rendered(source))
  }

  test('a task in a blockquote is a task on both sides', () => {
    const source = '> - [ ] quoted\n\n- [x] plain'

    expect(taskItems(source).map(item => item.label)).toEqual(['quoted', 'plain'])
    agree(source)
  })

  test('a task-shaped line in an indented code block is not a task', () => {
    const source = 'Some prose.\n\n    - [ ] code sample\n\n- [ ] real'

    expect(taskItems(source).map(item => item.label)).toEqual(['real'])
    agree(source)
  })

  test('a task-shaped line in an HTML block is not a task', () => {
    const source = '<div>\n- [ ] inside markup\n</div>\n\n- [ ] real'

    expect(taskItems(source).map(item => item.label)).toEqual(['real'])
    agree(source)
  })

  /** The parser finishes the inner item first; the numbering must not. */
  test('nested items are numbered outer first on both sides', () => {
    const source = '- [ ] outer\n  - [ ] inner\n- [ ] after'

    expect(taskItems(source).map(item => item.label)).toEqual(['outer', 'inner', 'after'])
    agree(source)
  })

  test('ticking the outer of a nested pair ticks the outer', () => {
    const result = toggleTask('- [ ] outer\n  - [ ] inner', 0, true)

    expect(result.ok && result.source).toBe('- [x] outer\n  - [ ] inner')
  })

  test('ticking a quoted task edits the quoted line and nothing else', () => {
    const result = toggleTask('> - [ ] quoted\n- [ ] plain', 0, true)

    expect(result.ok && result.source).toBe('> - [x] quoted\n- [ ] plain')
  })

  test('a body cannot forge an item with the marker characters', () => {
    const source = '- [ ] real \u00070:1\u0008 text'

    expect(taskItems(source)).toHaveLength(1)
    expect(taskItems(source)[0]!.checked).toBe(false)
  })

  /** The parser decodes `&#7;` to the character itself, after any stripping. */
  test('nor by writing the markers as entities', () => {
    const source = '- [ ] real &#7;-1:1&#8; &#5;0&#6; text\n- [ ] second'

    expect(taskItems(source).map(item => item.label)).toEqual(['real &#7;-1:1&#8; &#5;0&#6; text', 'second'])
    expect(rendered(source).map(item => item.index)).toEqual([0, 1])
  })
})
