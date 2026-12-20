/**
 * What a form says on the page it goes back to, signed so nobody else can say it.
 *
 * `refuse` and `succeed` in `./forge.ts` sent a browser back to its page with
 * the sentence in the query string - `?form_error=...`, `?form_notice=...` -
 * and the application layout printed whatever arrived there in the product's
 * own alert box. So anybody could write the alert: a link to
 * `/acme/api?form_error=Your session expired, sign in again at evil.example`
 * rendered that sentence as ReviewOS speaking, on a real page of the real
 * instance. Content spoofing, with the forge's own chrome around it.
 *
 * The framework already carries exactly this, safely: a form flash cookie,
 * signed with the application key, naming the page it is for and read for two
 * minutes (`@stacksjs/config`'s `sealFormFlash`, which the router uses for its
 * own refusals). This puts the forge's messages in the same cookie, and the
 * layout reads the cookie rather than the URL. A link can still carry
 * `?form_error=`; nothing displays it.
 */

import type { FormFlash } from '@stacksjs/config'
import process from 'node:process'
import { config, FORM_FLASH_COOKIE, FORM_FLASH_SECONDS, formFlashCookie, openFormFlash, sealFormFlash } from '@stacksjs/config'

/**
 * The key the flash is signed with: the framework's own, so a refusal sealed
 * here and one sealed by the router open the same way.
 *
 * Null when there is none, and then nothing is sealed and nothing is shown -
 * an unsigned message is precisely what this exists to refuse.
 */
export function flashKey(): string | null {
  let configured = ''
  try {
    configured = String((config as { app?: { key?: string } })?.app?.key ?? '').trim()
  }
  catch {
    configured = ''
  }

  const key = configured || String(process.env.APP_KEY ?? '').trim()
  return key || null
}

/** Whether the request came over https, for the cookie's `Secure` flag. */
function secureRequest(request: unknown): boolean {
  const read = (name: string): string => {
    const holder = request as { header?: (name: string) => unknown, headers?: { get?: (name: string) => unknown } } | null
    return String(holder?.header?.(name) ?? holder?.headers?.get?.(name) ?? '')
  }

  const forwarded = read('x-forwarded-proto').split(',')[0]?.trim().toLowerCase()
  const url = String((request as { url?: unknown } | null)?.url ?? '')
  return forwarded === 'https' || url.startsWith('https:')
}

/**
 * The `Set-Cookie` that carries a message to `page`, or null without a key.
 *
 * `page` may carry a query string; the flash names its path, which is what the
 * layout compares against.
 */
export function messageCookie(
  request: unknown,
  page: string,
  message: { formError?: string, notice?: string },
  now = Date.now(),
): string | null {
  const key = flashKey()
  if (!key)
    return null

  const mark = page.indexOf('?')
  const flash: FormFlash = {
    path: mark === -1 ? page : page.slice(0, mark),
    errors: {},
    old: {},
    expires: now + FORM_FLASH_SECONDS * 1000,
  }

  if (message.formError)
    flash.formError = message.formError
  if (message.notice)
    flash.notice = message.notice

  const sealed = sealFormFlash(flash, key)
  return sealed ? formFlashCookie(sealed, secureRequest(request)) : null
}

/** Adds a message cookie to a redirect, leaving it as it was without a key. */
export function withMessage(answer: Response, request: unknown, page: string, message: { formError?: string, notice?: string }): Response {
  const cookie = messageCookie(request, page, message)
  if (!cookie)
    return answer

  // A copy rather than the original: a redirect built by `Response.redirect`
  // has immutable headers, and appending to them throws.
  const headers = new Headers(answer.headers)
  headers.append('Set-Cookie', cookie)
  headers.set('Cache-Control', 'no-store')

  return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers })
}

export interface ShownMessages {
  formError: string
  notice: string
}

/**
 * What the page at `path` should say, from the signed cookie only.
 *
 * Never throws, because the layout calls it and a layout that throws renders
 * every page blank. Never reads the URL: that is the point.
 */
export function shownMessages(cookies: Record<string, string> | null | undefined, path: string): ShownMessages {
  const none = { formError: '', notice: '' }

  try {
    const sealed = cookies?.[FORM_FLASH_COOKIE]
    const key = flashKey()
    if (!sealed || !key)
      return none

    const opened = openFormFlash(String(sealed), key, path || '/')
    if (!opened)
      return none

    return {
      formError: String(opened.formError ?? '').slice(0, 300),
      notice: String(opened.notice ?? '').slice(0, 300),
    }
  }
  catch {
    return none
  }
}
