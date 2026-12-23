/**
 * One job's log as the run page shows it: the end, with the rest counted.
 *
 * The page used to read every job's whole log, earlier attempts included, hold
 * it as text and as events, and render all of it. A run with 28,000 lines was a
 * page of nine megabytes, and several of those at once is a page process at its
 * memory ceiling. So a log is read a page of chunks at a time and only the last
 * lines are kept. What needs the whole log - its length, a search, the line a
 * failure is about - is worked out as the chunks go past.
 */

import type { LogMatch } from '../../app/Actions/Workflow/logSearch'
import type { LogEvent } from '../../app/Actions/Runner/logevents'
import { looksLikeFailure, MAX_MATCHES, searchLog } from '../../app/Actions/Workflow/logSearch'
import { eventsFromText } from '../../app/Actions/Runner/logrender'
import { readLog } from '../../app/Actions/Runner/logs'

/** How many lines of one job's log a run page shows unless it is asked for all of them. */
export const LOG_TAIL_LINES = 1000

/** What reads the next chunks after a cursor. `readLog`, except in a test. */
export type ReadChunks = (after: number) => Promise<{
  chunks: ReadonlyArray<{ sequence: number, stream: string, content: string, events?: LogEvent[] }>
}>

export interface LogTail {
  /** The lines to show, with the group they start inside reopened. */
  events: LogEvent[]
  /** How many lines came before the first one shown. */
  skipped: number
  /** How many lines the log has. */
  total: number
  /** The last chunk read, which is where a live follower picks up. */
  cursor: number
  matches: LogMatch[]
  /** The lines around the first error, or the last few when nothing says so. */
  excerpt: string
}

export interface LogTailOptions {
  jobId: number
  jobName?: string
  attempt?: number
  /** How many lines to keep. `Infinity` for the whole log. */
  lines?: number
  query?: string
  read?: ReadChunks
}

const isLine = (event: LogEvent): boolean => event.type !== 'group' && event.type !== 'endgroup'

export async function readLogTail(options: LogTailOptions): Promise<LogTail> {
  const { jobId, jobName = '', attempt = 1, query = '' } = options
  const keep = Math.max(1, options.lines ?? LOG_TAIL_LINES)
  const read = options.read ?? ((after: number) => readLog(jobId, after, 200, attempt))
  const excerpt = excerptCollector()
  const matches: LogMatch[] = []

  let events: LogEvent[] = []
  let held = 0
  let total = 0
  let cursor = 0
  // The group the first kept line is inside, when its heading was dropped.
  let reopen: LogEvent | null = null

  const trim = (): void => {
    let from = 0
    while (held > keep) {
      const event = events[from++]!
      if (isLine(event))
        held -= 1
      else
        reopen = event.type === 'group' ? event : null
    }
    if (from > 0)
      events = events.slice(from)
  }

  for (;;) {
    const { chunks } = await read(cursor)
    if (chunks.length === 0)
      break

    for (const chunk of chunks) {
      excerpt.push(chunk.content)

      const sent = chunk.events?.length
        ? chunk.events
        : eventsFromText(chunk.content, chunk.stream === 'stderr' ? 'stderr' : 'stdout')

      for (const event of sent) {
        events.push(event)
        if (!isLine(event))
          continue

        held += 1
        total += 1
        // Numbered as the page numbers them, so a match always has a line to land on.
        if (query && matches.length < MAX_MATCHES) {
          for (const match of searchLog({ jobId, jobName, text: event.text.replaceAll('\n', ' '), query }))
            matches.push({ ...match, line: total })
        }
      }
    }

    // Once a page of chunks rather than once a line: the slice copies what is kept.
    trim()

    const next = chunks.at(-1)!.sequence
    if (next <= cursor)
      break
    cursor = next
  }

  return {
    events: reopen ? [reopen, ...events] : events,
    skipped: total - held,
    total,
    cursor,
    matches,
    excerpt: excerpt.text(),
  }
}

/**
 * The same lines `failureSummaries` would pick out of the whole text, without
 * holding the whole text: two before the first error and three after it, or the
 * last five.
 */
function excerptCollector(): { push: (text: string) => void, text: () => string } {
  let recent: string[] = []
  let found: string[] | null = null
  let partial = ''
  let limit = 0

  const line = (value: string): void => {
    if (found) {
      if (found.length < limit)
        found.push(value)
      return
    }
    recent.push(value)
    if (looksLikeFailure(value)) {
      found = recent.slice(-3)
      limit = found.length + 3
      recent = []
    }
    else if (recent.length > 5) {
      recent.shift()
    }
  }

  return {
    push(text) {
      const lines = (partial + text).split('\n')
      partial = lines.pop() ?? ''
      for (const value of lines)
        line(value)
    },
    text() {
      line(partial)
      partial = ''
      return (found ?? recent).join('\n')
    },
  }
}
