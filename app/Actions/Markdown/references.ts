/**
 * The references that make issue text useful: `#12`, `@handle`,
 * `owner/repo#12`, and bare commit SHAs, plus the closing keywords that link a
 * commit or a pull request to the issue it resolves.
 *
 * Pure parsing over a string. Turning a reference into a link needs the
 * database (does that issue exist? is it visible to this reader?), and that is
 * the caller's job; what a reference *is* lives here so it can be tested
 * against the ways text lies.
 */

/** Keywords git hosts have taught people to write. */
export const CLOSING_KEYWORDS = [
  'close',
  'closes',
  'closed',
  'fix',
  'fixes',
  'fixed',
  'resolve',
  'resolves',
  'resolved',
] as const

export interface IssueReference {
  /** Null when the reference is to an issue in the same repository. */
  owner: string | null
  repository: string | null
  number: number
}

export interface UserReference {
  handle: string
}

export interface ClosingReference extends IssueReference {
  keyword: string
}

/**
 * A reference together with where it sits in the text.
 *
 * The renderer needs the position to replace the reference with a link and
 * leave the rest of the run alone; everything else only cares what the
 * reference means, which is why the plain functions below drop it.
 */
export interface Located<T> {
  value: T
  index: number
  length: number
}

/**
 * Spans that are not prose: fenced blocks, indented blocks, and inline code.
 *
 * Everything below ignores these. `#1` inside a code sample is a comment or a
 * shell argument, and turning it into a link is both wrong and, for closing
 * keywords, destructive: a commit that quotes `fixes #12` in an example would
 * otherwise close issue 12.
 */
export function codeSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  const lines = text.split('\n')

  let offset = 0
  let fenceMarker: string | null = null
  let fenceStart = 0

  // Scanned a line at a time rather than by regex: a fence is a line-oriented
  // construct, and a regex that has to cope with an unterminated one either
  // stops early or swallows the rest of the document. Both were wrong here in
  // ways that only showed up on text with a fence in the middle.
  for (const line of lines) {
    const lineEnd = offset + line.length
    const opening = /^[ \t]*(`{3,}|~{3,})/.exec(line)

    if (fenceMarker === null) {
      if (opening) {
        fenceMarker = opening[1]![0]!
        fenceStart = offset
      }
    }
    else {
      // A fence closes on a line of the same character, at least as long.
      const closing = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (closing && closing[1]![0] === fenceMarker) {
        spans.push([fenceStart, lineEnd])
        fenceMarker = null
      }
    }

    offset = lineEnd + 1
  }

  // An unterminated fence runs to the end, which is how a renderer treats it.
  if (fenceMarker !== null)
    spans.push([fenceStart, text.length])

  // The fences are already in order and do not overlap, so whether an inline
  // span sits inside one is a binary search. It was `spans.some(...)` per
  // match, which is fences times backticks - quadratic in a body made of both.
  const fences = spans.slice()
  const inline = /`+[^`\n]*`+/g
  for (const match of text.matchAll(inline)) {
    const start = match.index!
    if (!within(fences, start))
      spans.push([start, start + match[0].length])
  }

  return spans.sort((a, b) => a[0] - b[0])
}

/**
 * Whether `index` falls inside one of these ranges.
 *
 * The ranges are sorted by start and do not overlap, which every caller here
 * guarantees, so this is a binary search rather than a walk.
 */
function within(ranges: ReadonlyArray<readonly [number, number]>, index: number): boolean {
  let low = 0
  let high = ranges.length - 1

  while (low <= high) {
    const middle = (low + high) >> 1
    const [from, to] = ranges[middle]!

    if (index < from)
      high = middle - 1
    else if (index >= to)
      low = middle + 1
    else
      return true
  }

  return false
}

/**
 * The whitespace-delimited tokens of a text that are URLs.
 *
 * `https://example.com/page#12` is an anchor and `owner/repo#12` is a
 * reference, and they are the same shape once the scheme is out of view.
 *
 * Computed once per text. The check used to walk outwards from every match to
 * find the token around it, so a single long token holding a thousand `#1`s
 * was walked a thousand times - quadratic in exactly the input somebody
 * hostile would choose.
 */
function urlTokens(text: string): Array<[number, number]> {
  const tokens: Array<[number, number]> = []

  for (const match of text.matchAll(/\S+/g)) {
    if (match[0].includes('://'))
      tokens.push([match.index!, match.index! + match[0].length])
  }

  return tokens
}

/** Characters an owner or repository name may contain after its first. */
function isNameCharacter(character: string | undefined): boolean {
  return character !== undefined && /[\w.-]/.test(character)
}

function isAlphanumeric(character: string | undefined): boolean {
  return character !== undefined && /[A-Za-z0-9]/.test(character)
}

/**
 * The `owner/repo` written immediately before the `#` at `hash`, if any.
 *
 * Read backwards from the `#` rather than forwards from wherever a name might
 * begin. The forwards pattern - an optional `owner/repo` group in front of
 * `#(\d+)` - is what the regex engine had to retry from every position in a
 * run of word characters, each attempt scanning to the end of the run, so a
 * long word with no `#` in it cost the square of its length. Anchored on the
 * `#`, every character is looked at a bounded number of times.
 *
 * `floor` is where the previous reference ended. A name cannot reach back into
 * text that already belonged to another reference, which is the same rule the
 * global regex enforced by resuming its search after each match.
 */
function prefixBefore(text: string, hash: number, floor: number): { start: number, owner: string, repository: string } | null {
  let repositoryStart = hash
  while (repositoryStart > floor && isNameCharacter(text[repositoryStart - 1]))
    repositoryStart -= 1

  const slash = repositoryStart - 1
  if (repositoryStart === hash || slash < floor || text[slash] !== '/' || !isAlphanumeric(text[repositoryStart]))
    return null

  let ownerStart = slash
  while (ownerStart > floor && isNameCharacter(text[ownerStart - 1]))
    ownerStart -= 1

  // A name starts with a letter or digit, so a run like `_.acme` names `acme`:
  // the leftmost start the old pattern would have accepted.
  while (ownerStart < slash && !isAlphanumeric(text[ownerStart]))
    ownerStart += 1

  if (ownerStart === slash)
    return null

  return {
    start: ownerStart,
    owner: text.slice(ownerStart, slash),
    repository: text.slice(repositoryStart, hash),
  }
}

/**
 * Issue references: `#12` and `owner/repo#12`.
 *
 * A `#` immediately after a word character is skipped: `abc#12` is part of a
 * URL fragment or an anchor far more often than it is a reference.
 */
export function scanIssueReferences(text: string): Array<Located<IssueReference>> {
  const spans = codeSpans(text)
  const urls = urlTokens(text)
  const found: Array<Located<IssueReference>> = []
  let floor = 0

  for (const match of text.matchAll(/#(\d+)\b/g)) {
    const hash = match.index!
    const end = hash + match[0].length
    const prefix = prefixBefore(text, hash, floor)
    floor = end

    const index = prefix ? prefix.start : hash

    if (within(spans, index) || within(urls, index))
      continue

    const before = index > 0 ? text[index - 1]! : ''
    // Only skip when the character before the `#` itself is a word character
    // and there is no owner/repo prefix.
    if (!prefix && /\w/.test(before))
      continue

    const number = Number(match[1])
    if (number === 0)
      continue

    found.push({
      value: {
        owner: prefix?.owner ?? null,
        repository: prefix?.repository ?? null,
        number,
      },
      index,
      length: end - index,
    })
  }

  return found
}

export function issueReferences(text: string): IssueReference[] {
  return scanIssueReferences(text).map(found => found.value)
}

/** Mentions: `@handle`, with their positions. */
export function scanUserReferences(text: string): Array<Located<UserReference>> {
  const spans = codeSpans(text)
  const found: Array<Located<UserReference>> = []
  const pattern = /@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\b/g

  for (const match of text.matchAll(pattern)) {
    const index = match.index!

    if (within(spans, index))
      continue

    // `user@example.com` is an email address, not a mention.
    const before = index > 0 ? text[index - 1]! : ''
    if (/[\w.-]/.test(before))
      continue

    found.push({
      value: { handle: match[1]!.toLowerCase() },
      index,
      length: match[0].length,
    })
  }

  return found
}

/** Mentions: `@handle`. */
export function userReferences(text: string): UserReference[] {
  return scanUserReferences(text).map(found => found.value)
}

/** Bare commit SHAs, at least 7 hex characters, with their positions. */
export function scanCommitReferences(text: string): Array<Located<string>> {
  const spans = codeSpans(text)
  const found: Array<Located<string>> = []
  const pattern = /\b([0-9a-f]{7,40})\b/g

  for (const match of text.matchAll(pattern)) {
    if (within(spans, match.index!))
      continue

    // A run of decimal digits is a number, not a SHA.
    if (/^\d+$/.test(match[1]!))
      continue

    found.push({ value: match[1]!, index: match.index!, length: match[0].length })
  }

  return found
}

/** Bare commit SHAs, at least 7 hex characters. */
export function commitReferences(text: string): string[] {
  return scanCommitReferences(text).map(found => found.value)
}

/**
 * Issues a piece of text says it closes.
 *
 * Used on push and on merge, so a false positive closes somebody's issue: the
 * keyword must be its own word, and the reference must follow it directly.
 */
export function closingReferences(text: string): ClosingReference[] {
  const spans = codeSpans(text)
  const urls = urlTokens(text)
  const found: ClosingReference[] = []
  const keywords = CLOSING_KEYWORDS.join('|')
  // `(?:\s*:)?\s+` rather than `\s*:?\s+`. They accept the same text, but the
  // second gives a run of spaces two quantifiers to share, and the engine tries
  // every way of splitting it before giving up: a keyword followed by a long
  // run of whitespace and no `#` cost the square of the run.
  const pattern = new RegExp(
    `\\b(${keywords})\\b(?:\\s*:)?\\s+(?:([A-Za-z0-9][\\w.-]*)\\/([A-Za-z0-9][\\w.-]*))?#(\\d+)\\b`,
    'gi',
  )

  for (const match of text.matchAll(pattern)) {
    if (within(spans, match.index!) || within(urls, match.index!))
      continue

    const number = Number(match[4])
    if (number === 0)
      continue

    found.push({
      keyword: match[1]!.toLowerCase(),
      owner: match[2] ?? null,
      repository: match[3] ?? null,
      number,
    })
  }

  return found
}
