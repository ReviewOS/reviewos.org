/**
 * A length of time in milliseconds, as a reader wants to see it.
 *
 * One rule for the tests screen and the insight screen, which each had their
 * own and each got the carry wrong. Rounding the minutes turned 90 seconds into
 * "2m 30s" - `Math.round(1.5)` is two - and rounding the remainder turned 119.6
 * seconds into "1m 60s". Every unit here is floored and the remainder carried,
 * so the parts always add back up to no more than the whole.
 *
 * Kept free of imports so a view can reach it on one line and a unit test can
 * pin it without a database.
 */
export function formatDuration(value: number | null | undefined, empty = '-'): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value)) || Number(value) < 0)
    return empty

  const ms = Number(value)

  if (ms < 1000)
    return `${Math.floor(ms)}ms`

  // Tenths, floored: 59.96 seconds is "59.9s" rather than a "60.0s" that
  // should already have been a minute.
  if (ms < 60_000)
    return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`

  const seconds = Math.floor(ms / 1000)
  if (seconds < 3600)
    return `${Math.floor(seconds / 60)}m ${seconds % 60}s`

  const minutes = Math.floor(seconds / 60)
  if (minutes < 24 * 60)
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`

  const hours = Math.floor(minutes / 60)
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}
