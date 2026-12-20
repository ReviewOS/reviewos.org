import { writeHeaders } from './csrf'

export async function previewWikiMarkdown(endpoint: string, body: string): Promise<string> {
  const answer = await fetch(endpoint, { method: 'POST', headers: writeHeaders('application/json'), body: JSON.stringify({ body }) })
  // Status first, then the body. A proxy's 502 or a login redirect answers
  // HTML, and calling json() on it threw a SyntaxError that the caller showed
  // instead of the reason; an error body that is JSON still gives its message.
  if (!answer.ok) {
    const failure = await answer.json().catch(() => null)
    throw new Error(String(failure?.error ?? 'The preview could not be loaded'))
  }

  const data = await answer.json().catch(() => null)
  if (!data)
    throw new Error('The preview could not be loaded')

  return String(data.html ?? '')
}
