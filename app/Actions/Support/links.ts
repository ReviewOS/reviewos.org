/**
 * An address that is safe to put in an `href`, or the empty string.
 *
 * Escaping stops a value breaking out of the attribute. It does nothing about
 * what the attribute then *means*: `javascript:alert(1)` survives HTML escaping
 * intact, and an anchor carrying it runs script in this origin when somebody
 * clicks it. Deployment URLs and check details links are written by tokens
 * rather than people - a CI job, a deploy hook - and rendered on the pull
 * request page next to a reviewer's cursor, so a token that can report a check
 * could otherwise plant script on the most visited page in the product.
 *
 * Only http and https pass. Anything else - other schemes, relative paths,
 * values that do not parse - reads as no link at all, which every caller
 * already renders as "nothing to show".
 */
export function webUrl(value: unknown): string {
  const text = String(value ?? '').trim()
  if (!text)
    return ''

  try {
    const parsed = new URL(text)

    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? text : ''
  }
  catch {
    return ''
  }
}
