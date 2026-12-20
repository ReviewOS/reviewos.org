/**
 * A title, flattened to one line.
 *
 * Issue and pull request titles travel into places where a line break is
 * structure rather than text: an email `Subject:` header, where a CR or LF
 * starts a new header; a push notification; a plain-text digest line. A title
 * is one line in every interface that shows it, so it is stored as one.
 *
 * Every control character (C0, DEL and C1) becomes a space, as do the Unicode
 * line and paragraph separators, and runs of whitespace collapse to one.
 */
export function singleLine(value: unknown): string {
  return String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}
