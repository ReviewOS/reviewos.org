// The issuer a cloud provider pins, and where it comes from.
//
// A verifier fetches the discovery document, remembers its `issuer`, and from
// then on refuses any token whose `iss` differs. So the value has to be the
// address the world uses - https, the public name - and it must not be
// something a caller can choose. The document used to read both halves off the
// incoming request: behind a proxy terminating TLS that was `http://`, and the
// host was the `Host` header, in a response cached publicly for five minutes.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import process from 'node:process'
import { oidcIssuer } from '../../app/Actions/Api/issuer'

let saved: string | undefined

beforeEach(() => {
  saved = process.env.APP_URL
})

afterEach(() => {
  if (saved === undefined)
    delete process.env.APP_URL
  else
    process.env.APP_URL = saved
})

/** The discovery document, answered for a request that names whatever host it likes. */
async function discoveryFor(url: string): Promise<any> {
  const action: any = (await import('../../app/Actions/Api/OpenIdConfigurationAction')).default
  const answer: Response = await action.handle({ url, get: () => undefined })

  return await answer.json()
}

describe('the discovery document', () => {
  test('names the configured address, whatever Host the request carried', async () => {
    process.env.APP_URL = 'https://forge.example.org'

    const document = await discoveryFor('http://10.0.0.5:9200/.well-known/openid-configuration')

    expect(document.issuer).toBe('https://forge.example.org')
    expect(document.jwks_uri).toBe('https://forge.example.org/.well-known/jwks.json')
  })

  test('is https behind a proxy that hands the process plain http', async () => {
    // `APP_URL` written as a bare host is the common deployment spelling.
    process.env.APP_URL = 'forge.example.org'

    const document = await discoveryFor('http://localhost:3072/.well-known/openid-configuration')

    expect(document.issuer).toBe('https://forge.example.org')
  })

  test('agrees with the helper the token endpoint is meant to share', async () => {
    process.env.APP_URL = 'https://forge.example.org/'

    const document = await discoveryFor('http://anything/.well-known/openid-configuration')

    expect(document.issuer).toBe(oidcIssuer())
    expect(oidcIssuer().endsWith('/')).toBe(false)
  })
})
