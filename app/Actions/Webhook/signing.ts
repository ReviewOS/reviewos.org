/**
 * Signing webhook deliveries, and deciding when to give up on one.
 *
 * The signature is what lets a receiver believe a payload came from here. It is
 * computed over the exact bytes sent, because a receiver that re-serialises the
 * JSON before checking will compute a different digest for the same object and
 * conclude, correctly from its point of view, that the delivery is forged.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * The body-only signature, kept for receivers written against it.
 *
 * It proves the bytes came from here and says nothing about when, so anybody
 * who saw one delivery - a proxy log, a misdirected redirect - can post it
 * again forever and it verifies. New receivers should check
 * `TIMESTAMPED_SIGNATURE_HEADER` instead.
 */
export const SIGNATURE_HEADER = 'x-reviewos-signature-256'

/** Seconds since the epoch at signing, covered by the timestamped signature. */
export const TIMESTAMP_HEADER = 'x-reviewos-timestamp'

/** `sha256=<hex>` over `${timestamp}.${body}`. */
export const TIMESTAMPED_SIGNATURE_HEADER = 'x-reviewos-signature-v2'

export const EVENT_HEADER = 'x-reviewos-event'
export const DELIVERY_HEADER = 'x-reviewos-delivery'

/** Every header that is only meaningful to the receiver that was configured. */
export const SIGNED_HEADERS = [SIGNATURE_HEADER, TIMESTAMP_HEADER, TIMESTAMPED_SIGNATURE_HEADER] as const

/** How far a timestamp may be from the receiver's clock before it is refused. */
export const TIMESTAMP_TOLERANCE_SECONDS = 300

/**
 * The signature for a payload, as `sha256=<hex>`.
 *
 * Takes the body as a string rather than an object so the caller cannot sign
 * one serialisation and send another.
 */
export function signPayload(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`
}

/**
 * Whether a signature matches, compared in constant time.
 *
 * A plain `===` on a digest leaks how many leading bytes were right, which is
 * enough to recover the whole signature one byte at a time.
 */
export function verifySignature(body: string, secret: string, signature: string): boolean {
  const expected = signPayload(body, secret)

  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(signature ?? '', 'utf8')

  // timingSafeEqual throws on a length mismatch, which is itself a leak of the
  // length. The lengths are fixed here, so a mismatch is simply wrong.
  if (a.length !== b.length)
    return false

  return timingSafeEqual(a, b)
}

/**
 * The bytes a receiver gets for a payload, in the content type it asked for.
 *
 * `application/x-www-form-urlencoded` is one field, `payload`, holding the JSON
 * - the shape every form-based webhook receiver expects. Sending the raw JSON
 * under that content type, as this used to, gave a form parser one key made of
 * the whole document and no value. The JSON itself is what is logged and what
 * a redelivery replays, so the encoding happens here, at send time.
 */
export function encodeBody(json: string, contentType: string): string {
  if (contentType === 'application/x-www-form-urlencoded')
    return new URLSearchParams({ payload: json }).toString()

  return json
}

/**
 * The replay-resistant signature: the timestamp is inside the MAC, so a
 * captured delivery stops verifying once it is older than the receiver's
 * tolerance, and the timestamp cannot be refreshed without the secret.
 */
export function signTimestamped(body: string, secret: string, timestamp: number): string {
  return signPayload(`${Math.floor(timestamp)}.${body}`, secret)
}

/**
 * What a receiver does with the timestamped signature: check the MAC, then
 * check the time. Both, because a fresh timestamp on a forged body and a valid
 * MAC on an old one are each a replay.
 */
export function verifyTimestamped(
  body: string,
  secret: string,
  timestamp: string | number,
  signature: string,
  options: { now?: number, toleranceSeconds?: number } = {},
): boolean {
  const seconds = Number(timestamp)
  if (!Number.isInteger(seconds))
    return false

  const now = Math.floor((options.now ?? Date.now()) / 1000)
  if (Math.abs(now - seconds) > (options.toleranceSeconds ?? TIMESTAMP_TOLERANCE_SECONDS))
    return false

  return verifySignature(`${seconds}.${body}`, secret, signature)
}

/** How many times a delivery is attempted before the webhook is left alone. */
export const MAX_ATTEMPTS = 6

/**
 * The wait before each retry, by attempt: one minute, five, fifteen, then an
 * hour for every attempt after that.
 *
 * Minutes to hours, because the failures worth retrying are a deploy, a
 * restart, a load balancer swapping targets - outages measured in minutes, not
 * seconds. The previous curve doubled from two seconds (2, 4, 8, 16, 32) and
 * spent all five retries inside the first minute, so a receiver that was down
 * for a two minute deploy lost every delivery queued during it, while
 * `DeliverWebhookJob` described a schedule reaching an hour at the ceiling.
 */
const RETRY_SCHEDULE_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const

/**
 * How long to wait before attempt `attempt` (1-based, so attempt 1 is
 * immediate).
 *
 * Jittered over the lower half of each step. Without jitter, a receiver that
 * goes down takes every pending delivery with it and they all come back at the
 * same instant, which is how a struggling endpoint is kept down; jittering
 * downward rather than up keeps the ceiling an hour.
 */
export function retryDelayMs(attempt: number, jitter = Math.random()): number {
  if (attempt <= 1)
    return 0

  const step = Math.min(attempt - 2, RETRY_SCHEDULE_MS.length - 1)
  const base = RETRY_SCHEDULE_MS[step] ?? 60 * 60_000

  return Math.round(base * (0.5 + Math.min(1, Math.max(0, jitter)) * 0.5))
}

export interface DeliveryOutcome {
  status: number | null
  /** Set when the request never completed: timeout, DNS failure, refused. */
  error?: string
}

/**
 * Whether a failed delivery is worth attempting again.
 *
 * A 4xx means the receiver understood and refused, so repeating it changes
 * nothing; 408 and 429 are the exceptions, being explicitly "later". Anything
 * that never reached a server is worth another try.
 */
export function shouldRetry(outcome: DeliveryOutcome, attempt: number): boolean {
  if (attempt >= MAX_ATTEMPTS)
    return false

  if (outcome.status === null)
    return true

  if (outcome.status >= 200 && outcome.status < 300)
    return false

  if (outcome.status === 408 || outcome.status === 429)
    return true

  return outcome.status >= 500
}

/**
 * Whether a webhook has failed for long enough to be switched off.
 *
 * Kept separate from the retry decision: one delivery giving up is normal, a
 * webhook that has not succeeded in days is an endpoint nobody owns any more,
 * and continuing to call it is a slow outbound attack on somebody's server.
 */
export function shouldDeactivate(input: {
  consecutiveFailures: number
  daysSinceLastSuccess: number | null
}): boolean {
  if (input.consecutiveFailures < 20)
    return false

  // Never delivered at all is not evidence of abandonment on its own; it is
  // usually an endpoint that was never finished.
  if (input.daysSinceLastSuccess === null)
    return input.consecutiveFailures >= 50

  return input.daysSinceLastSuccess >= 7
}
