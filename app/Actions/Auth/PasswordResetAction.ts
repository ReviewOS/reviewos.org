import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { passwordResets } from '@stacksjs/auth'
import { clearedSignInCookies, wantsHtml } from './session'

/**
 * The shortest password this forge accepts, at registration and at reset.
 *
 * One number for both, exported so the reset form's `minlength` and hint read
 * it rather than restating it: the reset form said 8 while registration
 * refused anything under 10, so a reset was the way to get a weaker password
 * than the sign-up form allowed. Registration imports it too.
 */
export const MIN_PASSWORD = 10

/**
 * Ask for a password reset link, and use one.
 *
 * One endpoint for both halves of the flow, because they are the same
 * conversation and splitting them means two places that have to agree on how a
 * token is spelled. `operation=request` sends the mail; anything else with a
 * token resets.
 *
 * **The request half always answers the same way.** Whether the address is
 * registered here or not, the reply is "if that address has an account, a link
 * is on its way". Reporting the difference turns a public endpoint into a way
 * to test whether somebody has an account on this forge, which is the first
 * step of every credential-stuffing run - and on a forge it is worse than
 * usual, because the answer is also "does this person work here".
 *
 * Everything the token does is `@stacksjs/auth`'s `passwordResets`: it hashes
 * the token before storing it, expires it, rotates any outstanding one, revokes
 * every session and framework token on success, and mails a notice that the
 * password changed. None of that is reimplemented here. The one addition is
 * this instance's own `ros_` access tokens, which the framework does not know
 * about and which are revoked here after it succeeds.
 *
 * `.skipCsrf()` is not used and is not needed - the form is served by this
 * product, so it carries a token like every other form.
 */
export default new Action({
  name: 'PasswordReset',
  description: 'Request a password reset link, or use one',
  method: 'POST',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    email: { rule: schema.string() },
    operation: { rule: schema.string() },
    password: { rule: schema.string() },
    token: { rule: schema.string() },
  },

  async handle(request: RequestInstance) {
    const email = String(request.get('email') ?? '').trim().toLowerCase()

    if (!email)
      return answer(request, 422, { error: 'An email address is required' })

    const { accountForEmail } = await import('../Identity/emails')
    const account = await accountForEmail(email)
    const resets = passwordResets(account?.primaryEmail ?? email)

    if (String(request.get('operation') ?? 'request') === 'request') {
      /*
       * Failures are swallowed on purpose. `sendEmail` throws for an address
       * with no account, and a mail transport that is down throws too - and
       * both must look identical from outside, or the timing and the status
       * code between them become the oracle the flat message was written to
       * avoid.
       */
      try {
        await resets.sendEmail()
      }
      catch (error) {
        console.error('[auth] password reset request:', error)
      }

      return answer(request, 200, { sent: true }, '/login?reset=sent')
    }

    const token = String(request.get('token') ?? '')
    const password = String(request.get('password') ?? '')

    if (!token)
      return answer(request, 422, { error: 'That reset link is not valid' })

    // The same floor registration applies. A reset is the one moment somebody
    // is guaranteed to be choosing a password, and letting it be weaker than
    // the one they signed up with is a strange place to relax.
    if (password.length < MIN_PASSWORD)
      return answer(request, 422, { error: `A password needs at least ${MIN_PASSWORD} characters` })

    const result = await resets.resetPassword(token, password)

    if (!result.success)
      return answer(request, 422, { error: result.message ?? 'That reset link is not valid or has expired' })

    /*
     * This instance's own access tokens, which the framework does not know.
     *
     * `resetPassword` revokes the framework's sessions and tokens and stops
     * there: a `ros_` token minted by whoever had the password kept working
     * after the owner took the account back, which is the case a reset is for.
     * Revoked rather than deleted, so the audit trail still says which token
     * did what before the reset, and why it stopped.
     */
    if (account)
      await revokeAccessTokensOf(account.id)

    /*
     * Signed out everywhere, not signed in here. `resetPassword` revokes every
     * session and token, and it should: the usual reason to reset a password is
     * that somebody else may have had it. Handing back a fresh session at the
     * end of that would undo the one useful thing the reset just did for every
     * device except this one.
     */
    const answered = answer(request, 200, { reset: true }, '/login?reset=done')
    for (const cookie of await clearedSignInCookies(request)) answered.headers.append('Set-Cookie', cookie)
    answered.headers.set('Cache-Control', 'no-store')
    return answered
  },
})

/** Every live access token the account holds, revoked and audited one by one. */
async function revokeAccessTokensOf(userId: number): Promise<void> {
  const { revokeAccessToken } = await import('../Tokens/issue')
  const live = await db
    .selectFrom('access_tokens')
    .select(['id', 'prefix'])
    .where('user_id', '=', userId)
    .whereNull('revoked_at')
    .execute()

  for (const token of live) {
    await revokeAccessToken({
      id: Number(token.id),
      ownerId: userId,
      prefix: token.prefix ? String(token.prefix) : null,
      actorId: userId,
      reason: 'password reset',
    })
  }
}

/** JSON for a client, a redirect for a browser. The pattern the auth actions share. */
function answer(request: any, status: number, body: Record<string, unknown>, to?: string): Response {
  if (to && status < 400 && wantsHtml(request))
    return new Response(null, { status: 303, headers: { Location: to } })

  if (wantsHtml(request) && status >= 400) {
    // Back to the form with the reason in the query, since there is no session
    // flash and a reader who is told nothing tries the same thing again.
    const reason = encodeURIComponent(String(body.error ?? 'That did not work'))

    return new Response(null, { status: 303, headers: { Location: `/forgot-password?error=${reason}` } })
  }

  return response.json(body, status)
}
