/**
 * The name this instance signs workload identity tokens under.
 *
 * One function for the discovery document and for the token endpoint, because
 * the two have to agree to the character: a verifier fetches
 * `/.well-known/openid-configuration`, pins the `issuer` it finds there, and
 * then refuses every token whose `iss` differs - so a discovery document and a
 * minting path that each work the answer out for themselves are one refactor
 * away from tokens nobody accepts.
 *
 * **From configuration, never from the request.** Both used to read the origin
 * of the incoming request, and that is wrong twice over. Behind a proxy that
 * terminates TLS the process sees `http://`, so the issuer it advertised was a
 * plain-HTTP address no cloud provider will trust. And the host half is the
 * `Host` header, which the caller writes: the discovery document is cached
 * publicly for five minutes, so one request with a forged header could publish
 * somebody else's address as this instance's issuer to every reader of the
 * cache. `APP_URL` is the address the operator says the world uses, and it is
 * the only thing here an outsider cannot change.
 *
 * `appUrl` fills in a missing scheme as https for anything that is not a
 * loopback name, which is the rule an issuer needs: a trust policy written
 * against `https://reviewos.org` must match what the tokens carry.
 */

import { appUrl } from '../Atproto/client'

export function oidcIssuer(): string {
  return appUrl()
}
