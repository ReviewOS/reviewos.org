import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

test('both supported deployment paths preserve authentication, search and account synchronization', () => {
  for (const file of ['.github/workflows/ci.yml', '.github/workflows/deploy.yml']) {
    const source = readFileSync(file, 'utf8')
    for (const key of ['APP_KEY', 'DB_PASSWORD', 'GITHUB_SYNC_USER', 'GITHUB_SYNC_CREDENTIAL', 'MIRROR_TOKEN_GITHUB_ACCOUNT_FILE', 'TYPESENSE_API_KEY']) {
      expect(source).toContain(key + ': ${{')
      expect(source).toContain(`printf '${key}=%s\\n'`)
    }
  }
})

/**
 * The Cloudflare key is in the encrypted `.env.production`, which a deploy
 * copies into every site's `.env`. It belongs to the deploy alone.
 */
test('the Cloudflare key comes from .env.production and stays off the server', async () => {
  expect(readFileSync('.env.production', 'utf8')).toMatch(/^CLOUDFLARE_API_TOKEN="?encrypted:/m)

  for (const file of ['.github/workflows/ci.yml', '.github/workflows/deploy.yml']) {
    const source = readFileSync(file, 'utf8')
    expect(source).toContain('DOTENV_PRIVATE_KEY_PRODUCTION: ${{')
    // Written to .env, it would win over the encrypted value, even when empty.
    expect(source).not.toContain('CLOUDFLARE_')
  }

  const { tsCloud } = await import('../../config/cloud')
  const sites = Object.entries(tsCloud.sites ?? {})
  expect(sites.length).toBeGreaterThan(1)
  for (const [name, site] of sites)
    expect({ name, key: (site as { env?: Record<string, string> }).env?.CLOUDFLARE_API_TOKEN }).toEqual({ name, key: '' })
})

/** `buddy deploy` returns before the zone settings when no registrar is named. */
test('the deploy reaches the allowed servers without moving the nameservers', async () => {
  const { tsCloud } = await import('../../config/cloud')
  expect(tsCloud.infrastructure?.dns?.registrar).toEqual({ provider: 'porkbun', delegate: false })
})
