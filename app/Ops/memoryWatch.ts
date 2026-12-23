/**
 * Which pages were being asked for when the page process grew.
 *
 * The process is killed at its memory ceiling, sometimes within a minute of
 * starting, and the kill says nothing about why: it is not a request that
 * failed, so nothing logs it. This writes the line that was missing, while the
 * process is still alive to write it. It changes nothing about how a page is
 * served.
 *
 * Paths only, never the query, and anything shaped like a token is left out:
 * an unsubscribe link is a credential, and the journal is not the place for it.
 */

import { log } from '@stacksjs/logging'

const MB = 1024 * 1024
/** A rise worth a line. Ordinary pages move the process by tens of megabytes. */
export const JUMP_BYTES = 250 * MB
/** How far back a request still counts as a possible cause. */
export const RECENT_MS = 60_000
const SAMPLE_MS = 2000
const REMEMBERED = 200
const NAMED = 12

export interface MemoryWatch {
  /** A page was asked for. */
  saw: (path: string) => void
  /** Compare memory with its recent low, and say so when it jumped. */
  sample: () => void
}

export interface MemoryWatchOptions {
  rss?: () => number
  now?: () => number
  warn?: (line: string) => void
}

/** A path as it may be written to a log. */
export function loggablePath(path: string): string {
  return path
    .split('/')
    .map((part, index, parts) => parts[index - 1] === 'unsubscribe' || /^(?=.*\d)[\w.~%-]{32,}$/.test(part) ? '…' : part)
    .join('/')
    .slice(0, 160)
}

export function createMemoryWatch(options: MemoryWatchOptions = {}): MemoryWatch {
  const rss = options.rss ?? (() => process.memoryUsage.rss())
  const now = options.now ?? Date.now
  const warn = options.warn ?? ((line: string) => log.warn(line))

  let pages: Array<{ path: string, at: number }> = []
  // What a rise is measured from: the lowest reading since the last line.
  let low = { bytes: rss(), at: now() }

  return {
    saw(path) {
      pages.push({ path: loggablePath(path), at: now() })
      if (pages.length > REMEMBERED)
        pages = pages.slice(-REMEMBERED / 2)
    },
    sample() {
      const bytes = rss()
      const at = now()

      if (bytes <= low.bytes) {
        low = { bytes, at }
        return
      }
      if (bytes - low.bytes < JUMP_BYTES)
        return

      const since = Math.min(low.at, at - RECENT_MS)
      const counts = new Map<string, number>()
      for (const page of pages) {
        if (page.at >= since)
          counts.set(page.path, (counts.get(page.path) ?? 0) + 1)
      }
      // Newest last in the list of pages, so newest first here.
      const named = [...counts].reverse().slice(0, NAMED).map(([path, count]) => count > 1 ? `${path} x${count}` : path)
      const more = counts.size - named.length

      warn(`[memory] page process at ${Math.round(bytes / MB)} MB, up ${Math.round((bytes - low.bytes) / MB)} MB in ${Math.round((at - low.at) / 1000)}s. `
        + `Pages asked for, newest first: ${named.join(', ') || 'none'}${more > 0 ? `, and ${more} more` : ''}`)

      // From here, so a process still climbing says so again at the next step.
      low = { bytes, at }
    },
  }
}

let watch: MemoryWatch | undefined

/**
 * Note a page request, and start watching on the first one.
 *
 * Started here rather than at import, because this module is reachable from
 * configuration that every process loads and only one of them renders pages.
 */
export function watchPageMemory(request: Request): void {
  try {
    if (!watch) {
      watch = createMemoryWatch()
      const timer = setInterval(() => watch?.sample(), SAMPLE_MS)
      timer.unref?.()
    }
    watch.saw(new URL(request.url).pathname)
    // Also here: rendering can hold the event loop past several timer ticks.
    watch.sample()
  }
  catch {
    // Watching memory never costs anybody a page.
  }
}
