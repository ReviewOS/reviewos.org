import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'

/**
 * The cookie that ties an AT Protocol authorization to the browser that began it.
 *
 * The callback used to look its `state` up in `atproto_auth_requests` and
 * nothing else, so a state was good in whichever browser presented it. That is
 * login CSRF: somebody starts a sign-in as their own identity, stops at the
 * redirect, and hands the callback link to someone else, whose browser then
 * signs in to the first person's account - and whatever they type next lands
 * there. The state is now also held in an HttpOnly cookie set when the flow
 * starts, and the callback refuses a state its own browser did not carry, the
 * way `SocialCallbackAction` already did for the other providers.
 */
export const ATPROTO_STATE_COOKIE = 'reviewos_atproto_state'

/** The state this browser was given when it started, or null. */
export function stateFromCookie(request: any): string | null {
  const header = String(request?.headers?.get?.('cookie') ?? request?.get?.('cookie') ?? '')
  const match = header.split(';').map(part => part.trim()).find(part => part.startsWith(`${ATPROTO_STATE_COOKIE}=`))

  if (!match)
    return null

  const value = decodeURIComponent(match.slice(ATPROTO_STATE_COOKIE.length + 1))

  return value || null
}

/** Constant time, so a mismatch cannot be found one character at a time. */
export function sameState(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)

  return left.length === right.length && timingSafeEqual(left, right)
}
