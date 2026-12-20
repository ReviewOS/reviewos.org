/**
 * Whether a job's `permissions:` let it ask for an identity token.
 *
 * Actions' rule, read the way `Workflow/permissions.ts` reads the others: a
 * job's block replaces the workflow's rather than adding to it, `write-all`
 * grants it, and a block that does not name `id-token: write` - `read-all`
 * included, since the permission has no read level - does not. A job that
 * wrote `permissions: { contents: read }` has said what its token may do, and
 * minting it the strongest credential this instance issues regardless was the
 * endpoint not reading the file at all.
 *
 * **Absent is its own answer.** A workflow with no `permissions:` anywhere has
 * been able to mint a token since identity tokens existed, and the documented
 * example asks for one without a block; refusing it is a decision about every
 * existing deploy, made somewhere other than in a fix. `undeclared` lets the
 * caller make it.
 */
export type IdTokenGrant = 'granted' | 'refused' | 'undeclared'

export function idTokenGrant(workflow: unknown, job: unknown): IdTokenGrant {
  const fromJob = grantIn(parseStored(job))
  if (fromJob !== 'undeclared')
    return fromJob

  return grantIn(parseStored(workflow))
}

/** One `permissions:` block's answer, in any of the shapes Actions accepts. */
function grantIn(value: unknown): IdTokenGrant {
  if (value === undefined || value === null)
    return 'undeclared'

  if (typeof value === 'string')
    return value.trim().toLowerCase() === 'write-all' ? 'granted' : 'refused'

  if (typeof value !== 'object' || Array.isArray(value))
    return 'undeclared'

  for (const [key, level] of Object.entries(value as Record<string, unknown>)) {
    if (String(key).trim().toLowerCase() === 'id-token')
      return String(level ?? '').trim().toLowerCase() === 'write' ? 'granted' : 'refused'
  }

  return 'refused'
}

/** A column holds JSON; a parser hands back the object it already read. */
function parseStored(value: unknown): unknown {
  if (typeof value !== 'string')
    return value

  const text = value.trim()
  if (!text)
    return null

  try {
    return JSON.parse(text)
  }
  catch {
    return null
  }
}
