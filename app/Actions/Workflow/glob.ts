/**
 * The one wildcard matcher every workflow pattern goes through.
 *
 * Branch filters, path filters, notification rules, deploy policies, owner
 * workflow selectors and repair policies all accept a `*` somewhere, and each
 * used to compile its pattern to a regular expression of `.*` and `[^/]*`. A
 * pattern with many stars is then a backtracking bomb: `*****...X` against a
 * long name without an `X` tries every way of dividing the name between the
 * stars, and the pattern is written by whoever can push a workflow file or edit
 * a rule. One pattern like that held the event loop for as long as it took.
 *
 * So the pattern is read into tokens and matched by stepping a set of
 * positions through the value, one character at a time. The cost is the
 * pattern's length times the value's, whatever the pattern holds, and there is
 * no input that makes it worse.
 */

export type GlobToken =
  | { kind: 'literal', char: string }
  /** `?`: one character that is not a separator. */
  | { kind: 'one' }
  /** `*` in a path pattern: any run of characters that does not cross a `/`. */
  | { kind: 'segment' }
  /** `**`, or `*` where separators mean nothing: any run of characters at all. */
  | { kind: 'any' }

/** Whether a token may match nothing, and so may be stepped over without input. */
function optional(token: GlobToken): boolean {
  return token.kind === 'segment' || token.kind === 'any'
}

/** Mark every position reachable from the marked ones without reading a character. */
function close(tokens: readonly GlobToken[], live: Uint8Array): void {
  // Forward only, so one pass in order reaches everything: a run of stars is
  // stepped over in the same sweep that found the first of them.
  for (let at = 0; at < tokens.length; at++) {
    if (live[at] && optional(tokens[at] as GlobToken))
      live[at + 1] = 1
  }
}

/** Whether `value` matches the whole of a tokenized pattern. */
export function matchGlob(tokens: readonly GlobToken[], value: string): boolean {
  let live = new Uint8Array(tokens.length + 1)
  live[0] = 1
  close(tokens, live)

  // By UTF-16 unit rather than code point, as a regular expression without the
  // `u` flag reads it, so a pattern and a value are split the same way.
  for (let index = 0; index < value.length; index++) {
    const char = value[index] as string
    const next = new Uint8Array(tokens.length + 1)
    let any = false

    for (let at = 0; at < tokens.length; at++) {
      if (!live[at])
        continue

      const token = tokens[at] as GlobToken

      if (token.kind === 'literal') {
        if (token.char === char) {
          next[at + 1] = 1
          any = true
        }
      }
      else if (token.kind === 'one') {
        if (char !== '/') {
          next[at + 1] = 1
          any = true
        }
      }
      else if (token.kind === 'segment') {
        if (char !== '/') {
          next[at] = 1
          any = true
        }
      }
      else {
        next[at] = 1
        any = true
      }
    }

    if (!any)
      return false

    close(tokens, next)
    live = next
  }

  return live[tokens.length] === 1
}

/**
 * A pattern where `*` is any run of characters and everything else is itself.
 *
 * The shape branch policies, notification rules and owner selectors use: a
 * branch name's `/` is not a separator to anybody writing `release/*`.
 */
export function starTokens(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = []

  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index] as string

    if (char === '*') {
      // A run of stars means what one star means, so it is kept as one.
      if (tokens.at(-1)?.kind !== 'any')
        tokens.push({ kind: 'any' })
    }
    else {
      tokens.push({ kind: 'literal', char })
    }
  }

  return tokens
}

/** Whether `value` matches a pattern where `*` is any run of characters. */
export function starMatches(pattern: string, value: string): boolean {
  return matchGlob(starTokens(pattern), value)
}
