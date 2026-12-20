/**
 * How much text one body may hold.
 *
 * Every issue body and comment is parsed on write (mentions, references,
 * closing keywords) and rendered on every read, so its length is a cost paid
 * by the server each time anybody opens the page. With no cap, one request
 * could store a body the renderer then spends seconds on for every reader.
 *
 * 65,536 characters, the figure other forges use, so a body moved between
 * them fits on both sides. Counted as JavaScript counts a string's length,
 * which is the measure the validator and the renderer both see.
 */
export const BODY_LIMIT = 65_536

/** Whether this text is over the limit. */
export function bodyTooLong(text: string): boolean {
  return text.length > BODY_LIMIT
}

/** The refusal, worded once so both write paths say the same thing. */
export const BODY_TOO_LONG = `That is too long. A body can hold at most ${BODY_LIMIT.toLocaleString('en-US')} characters.`
