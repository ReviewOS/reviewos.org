// The second factor, between a correct password and a session.
//
// Whoever reaches this step already has the password, so it is the last thing
// standing. It had no failure counter - six digits, guessed as fast as the
// route throttle allowed per caller - and an accepted code stayed good for its
// whole window, so one read over a shoulder signed a second session in.

import { describe, expect, test } from 'bun:test'
import { generateTwoFactorSecret, generateTwoFactorToken } from '@stacksjs/auth'
import { guardedSecondFactor, SECOND_FACTOR_MAX_FAILURES } from '../../app/Actions/Auth/LoginAction'

/** A user id nothing else in the suite uses, so cache keys cannot collide. */
function someone(): { id: number, two_factor_secret: string } {
  return { id: 2_000_000_000 + Math.floor(Math.random() * 100_000_000), two_factor_secret: generateTwoFactorSecret() }
}

/** A six-digit code that is not the current one. */
async function wrongCode(secret: string): Promise<string> {
  const right = await generateTwoFactorToken(secret)
  return right === '000000' ? '111111' : '000000'
}

describe('a TOTP code', () => {
  test('is accepted once', async () => {
    const user = someone()
    const code = await generateTwoFactorToken(user.two_factor_secret)

    expect(await guardedSecondFactor(user, code)).toBe(true)
  })

  test('and refused when it is offered again', async () => {
    const user = someone()
    const code = await generateTwoFactorToken(user.two_factor_secret)

    expect(await guardedSecondFactor(user, code)).toBe(true)
    expect(await guardedSecondFactor(user, code)).toBe(false)
  })

  test('a replay by one account does not burn the code for another', async () => {
    const first = someone()
    const second = { ...someone(), two_factor_secret: first.two_factor_secret }
    const code = await generateTwoFactorToken(first.two_factor_secret)

    expect(await guardedSecondFactor(first, code)).toBe(true)
    expect(await guardedSecondFactor(second, code)).toBe(true)
  })
})

describe('wrong codes', () => {
  test(`lock the step after ${SECOND_FACTOR_MAX_FAILURES}, even against the right code`, async () => {
    const user = someone()
    const wrong = await wrongCode(user.two_factor_secret)

    for (let i = 0; i < SECOND_FACTOR_MAX_FAILURES; i++)
      expect(await guardedSecondFactor(user, wrong)).toBe(false)

    expect(await guardedSecondFactor(user, await generateTwoFactorToken(user.two_factor_secret))).toBe('locked')
  })

  test('below the limit, a right code still works and clears the count', async () => {
    const user = someone()
    const wrong = await wrongCode(user.two_factor_secret)

    for (let i = 0; i < SECOND_FACTOR_MAX_FAILURES - 1; i++)
      await guardedSecondFactor(user, wrong)

    expect(await guardedSecondFactor(user, await generateTwoFactorToken(user.two_factor_secret))).toBe(true)

    // Cleared: another full allowance of mistakes before the lock.
    for (let i = 0; i < SECOND_FACTOR_MAX_FAILURES - 1; i++)
      expect(await guardedSecondFactor(user, wrong)).toBe(false)
  })
})
