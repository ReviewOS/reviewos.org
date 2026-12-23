import type { LogEvent } from '../../app/Actions/Runner/logevents'
import { describe, expect, test } from 'bun:test'
import { eventsFromText, renderLog } from '../../app/Actions/Runner/logrender'
import { readLogTail } from '../../resources/functions/runLogTail'
import { failureSummaries } from '../../resources/functions/runDiagnostics'

/** Chunks handed out a few at a time, the way the table is read. */
function stored(contents: Array<string | LogEvent[]>, size = 3) {
  const rows = contents.map((one, index) => typeof one === 'string'
    ? { sequence: index + 1, stream: 'stdout', content: one }
    : { sequence: index + 1, stream: 'stdout', content: '', events: one })
  return async (after: number) => ({ chunks: rows.filter(row => row.sequence > after).slice(0, size) })
}

const numbered = (count: number, per = 7) => Array.from({ length: Math.ceil(count / per) }, (_, chunk) =>
  Array.from({ length: Math.min(per, count - chunk * per) }, (_, line) => `line ${chunk * per + line + 1}\n`).join(''))
const event = (type: LogEvent['type'], text = ''): LogEvent => ({ type, text, at: '', stream: 'stdout' })

describe('the end of a log', () => {
  test('is the last lines, numbered as the whole log numbers them', async () => {
    const log = await readLogTail({ jobId: 9, lines: 10, read: stored(numbered(100)) })

    expect(log).toMatchObject({ total: 100, skipped: 90, cursor: 15 })
    expect(log.events.map(one => one.text)).toEqual(Array.from({ length: 10 }, (_, i) => `line ${91 + i}`))

    const html = renderLog(log.events, { jobId: 9, skipped: log.skipped })
    expect(html).toContain('id="log-9-91"')
    expect(html).toContain('id="log-9-100"')
    expect(html).not.toContain('id="log-9-90"')
  })

  test('is the whole log when it is short, or asked for', async () => {
    const contents = numbered(40)
    const whole = renderLog(contents.flatMap(text => eventsFromText(text)), { jobId: 9 })
    for (const lines of [undefined, 40, Number.POSITIVE_INFINITY]) {
      const log = await readLogTail({ jobId: 9, lines, read: stored(contents) })
      expect(log.skipped).toBe(0)
      expect(renderLog(log.events, { jobId: 9, skipped: log.skipped })).toBe(whole)
    }
  })

  test('keeps the fold it starts inside, and not one that had closed', async () => {
    const inside = await readLogTail({ jobId: 9, lines: 2, read: stored([[event('group', 'Install'), event('line', 'a'), event('line', 'b'), event('line', 'c'), event('endgroup')]]) })
    expect(inside.events.map(one => one.text)).toEqual(['Install', 'b', 'c', ''])

    const after = await readLogTail({ jobId: 9, lines: 1, read: stored([[event('group', 'Install'), event('line', 'a'), event('endgroup'), event('line', 'b'), event('line', 'c')]]) })
    expect(after.events.map(one => one.text)).toEqual(['c'])
  })

  test('is nothing for a job that printed nothing', async () => {
    expect(await readLogTail({ jobId: 9, read: stored([]) })).toMatchObject({ events: [], total: 0, skipped: 0, cursor: 0, excerpt: '' })
  })
})

test('a search covers the lines that are not shown', async () => {
  const log = await readLogTail({ jobId: 9, jobName: 'unit', lines: 10, query: 'LINE 4', read: stored(numbered(60)) })
  expect(log.matches.map(match => match.line)).toEqual([4, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49])
  expect(log.matches[0]).toMatchObject({ jobId: 9, jobName: 'unit', text: 'line 4' })
})

test('the failure excerpt is the one the whole text gives', async () => {
  const error = '\x1B[31merror\x1B[0m: it broke\n'
  for (const contents of [
    [...numbered(30), error, ...numbered(30)],
    [error, ...numbered(9)],
    ['a\n', error],
    [...numbered(30), 'an er', 'ror split over two chunks\nafter\n'],
    numbered(30),
    ['no newline at the end'],
    ['one\ntwo\n'],
  ]) {
    const log = await readLogTail({ jobId: 9, lines: 3, read: stored(contents) })
    const summary = (content: string) => failureSummaries([{ id: 9, state: 'failed', name: 'unit', attempt: 1 }], [], [{ workflow_job_id: 9, attempt: 1, content }])[0]!.excerpt
    expect(summary(log.excerpt)).toBe(summary(contents.join('')))
  }
})
