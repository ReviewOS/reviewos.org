import { expect, test } from 'bun:test'
import { tsCloud } from '../../config/cloud'
import { deploymentHookSecret } from '../../cloud/git-hooks'

test('deployment hook credentials are stable, distinct from the application key and shared by both sites', () => {
  const key = 'fixture-application-key-never-a-real-secret'
  const secret = deploymentHookSecret(key)
  expect(secret).toMatch(/^[a-f0-9]{64}$/)
  expect(secret).toBe(deploymentHookSecret(key))
  expect(secret).not.toBe(key)
  expect(secret).not.toBe(deploymentHookSecret(key + 'other'))
  expect(deploymentHookSecret('')).toBe('')
  expect(deploymentHookSecret(key, 'a-separate-explicit-credential')).toBe('a-separate-explicit-credential')
  expect(() => deploymentHookSecret(key, 'short')).toThrow()
  const sites = (tsCloud as any).sites
  expect(sites.reviewos.env.GIT_HOOK_SECRET).toBe(sites.api.env.GIT_HOOK_SECRET)
  expect(sites.reviewos.env.GIT_HOOK_URL).toBe('http://127.0.0.1:3073')
  expect(sites.api.env.GIT_HOOK_URL).toBe(sites.reviewos.env.GIT_HOOK_URL)
  expect(sites.reviewos.preStart).toContain('bun node_modules/@stacksjs/buddy/dist/cli.js git:hooks')
})

/*
 * The hooks fail closed, so a blank GIT_HOOK_SECRET has to mean "derive one",
 * not "refuse every push", on every instance rather than only managed ones.
 */
test('a blank hook secret is derived from APP_KEY and handed to git', async () => {
  const { hookSecret } = await import('../../app/Actions/Git/hooks')
  const { gitEnvironment } = await import('../../app/Actions/Git/git')
  const saved = { secret: process.env.GIT_HOOK_SECRET, key: process.env.APP_KEY }
  try {
    process.env.APP_KEY = 'base64:a-key-long-enough-to-derive-from'
    process.env.GIT_HOOK_SECRET = ''
    const derived = deploymentHookSecret(process.env.APP_KEY)
    expect(hookSecret()).toBe(derived)
    expect(gitEnvironment().GIT_HOOK_SECRET).toBe(derived)

    // One somebody set is used as it is, and a short one is not papered over.
    process.env.GIT_HOOK_SECRET = 'an-explicit-secret-of-length'
    expect(hookSecret()).toBe('an-explicit-secret-of-length')
    expect(gitEnvironment().GIT_HOOK_SECRET).toBe('an-explicit-secret-of-length')
    process.env.GIT_HOOK_SECRET = 'short'
    expect(hookSecret()).toBeNull()

    // With nothing to derive from, there is no secret and the hooks refuse.
    process.env.GIT_HOOK_SECRET = ''
    process.env.APP_KEY = ''
    expect(hookSecret()).toBeNull()
  }
  finally {
    process.env.GIT_HOOK_SECRET = saved.secret ?? ''
    process.env.APP_KEY = saved.key ?? ''
  }
})
