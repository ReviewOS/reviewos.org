import { describe, expect, test } from 'bun:test'
import { cloneUrl, importToken, webBase } from '../../app/Actions/Import/forges'
import { GitLabClient } from '../../app/Actions/Import/gitlab-client'

/**
 * Where an import clones from, and whose credential it presents.
 *
 * Both used to assume GitHub whatever the forge: the clone came from
 * `https://github.com/{owner}/{name}.git`, so a GitLab import paired GitLab's
 * issues with github.com's same-named repository, and `GITHUB_TOKEN` was sent
 * to any GitLab or Gitea host the command was pointed at.
 */
describe('the clone URL', () => {
  test('comes from the forge the metadata comes from', () => {
    expect(cloneUrl('gitlab', 'https://gitlab.example.com/api/v4', 'acme', 'api')).toBe('https://gitlab.example.com/acme/api.git')
    expect(cloneUrl('gitea', 'https://codeberg.org/api/v1', 'acme', 'api')).toBe('https://codeberg.org/acme/api.git')
  })

  test('is github.com for GitHub, whichever way the API was named', () => {
    expect(cloneUrl('github', undefined, 'acme', 'api')).toBe('https://github.com/acme/api.git')
    expect(cloneUrl('github', 'https://api.github.com', 'acme', 'api')).toBe('https://github.com/acme/api.git')
    expect(cloneUrl('github', 'https://ghe.example.com/api/v3', 'acme', 'api')).toBe('https://ghe.example.com/acme/api.git')
  })

  test('honours GITHUB_CLONE_BASE for GitHub, and only for GitHub', () => {
    const env = { GITHUB_CLONE_BASE: '/tmp/source/' }

    expect(cloneUrl('github', undefined, 'acme', 'api', env)).toBe('/tmp/source/acme/api.git')
    expect(cloneUrl('gitlab', 'https://gitlab.example.com/api/v4', 'acme', 'api', env)).toBe('https://gitlab.example.com/acme/api.git')
  })

  test('refuses a self-hosted forge with no address rather than guessing github.com', () => {
    expect(() => cloneUrl('gitlab', '', 'acme', 'api')).toThrow()
    expect(() => cloneUrl('gitea', undefined, 'acme', 'api')).toThrow()
  })

  test('webBase is the inverse of the API prefix', () => {
    expect(webBase('https://gitlab.example.com/api/v4/', 'gitlab')).toBe('https://gitlab.example.com')
    expect(webBase('https://gitea.example.com', 'gitea')).toBe('https://gitea.example.com')
  })
})

describe('the import token', () => {
  const env = { GITHUB_TOKEN: 'gh-secret', GITLAB_TOKEN: 'gl-secret', GITEA_TOKEN: 'gt-secret' }

  test('never sends the GitHub token to another forge', () => {
    expect(importToken('gitlab', undefined, { GITHUB_TOKEN: 'gh-secret' })).toBeNull()
    expect(importToken('gitea', null, { GITHUB_TOKEN: 'gh-secret' })).toBeNull()
  })

  test('reads each forge its own variable', () => {
    expect(importToken('github', undefined, env)).toBe('gh-secret')
    expect(importToken('gitlab', undefined, env)).toBe('gl-secret')
    expect(importToken('gitea', undefined, env)).toBe('gt-secret')
  })

  test('prefers a token given with the import', () => {
    expect(importToken('gitlab', 'given', env)).toBe('given')
  })
})

/**
 * A capped listing is a partial import, and has to say so.
 *
 * `issueComments` and `reviewComments` collect several listings and used to
 * answer a bare `ok`, so a project past the page cap imported some of its
 * comments and reported the stage complete.
 */
describe('GitLab comments past the page cap', () => {
  /** Every listing answers a full page with a next page waiting, for ever. */
  function endless(subject: Record<string, unknown>): typeof fetch {
    return (async (url: string) => {
      const notes = String(url).includes('/notes')
      const discussions = String(url).includes('/discussions')
      const body = notes || discussions
        ? (discussions ? [{ notes: [] }] : [])
        : [subject]

      return new Response(JSON.stringify(body), { headers: { 'x-next-page': '2', 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
  }

  test('issue comments report truncated', async () => {
    const client = new GitLabClient({ baseUrl: 'https://gitlab.example.com/api/v4', fetchImpl: endless({ iid: 1 }) })
    // The subjects listing never ends, so it stops at the cap; the notes under
    // each are empty, which keeps the fake to a few hundred calls.
    const page = await client.issueComments('acme', 'api')

    expect(page.ok).toBe(true)
    expect(page.truncated).toBe(true)
  })

  test('review comments report truncated', async () => {
    const client = new GitLabClient({ baseUrl: 'https://gitlab.example.com/api/v4', fetchImpl: endless({ iid: 1 }) })
    const page = await client.reviewComments('acme', 'api')

    expect(page.ok).toBe(true)
    expect(page.truncated).toBe(true)
  })

  test('a 404 reads without an em-dash', async () => {
    const client = new GitLabClient({
      baseUrl: 'https://gitlab.example.com/api/v4',
      fetchImpl: (async () => new Response('', { status: 404 })) as unknown as typeof fetch,
    })
    const page = await client.labels('acme', 'api')

    expect(page.ok).toBe(false)
    expect(page.error).not.toContain('\u2014')
  })
})
