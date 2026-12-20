// What a test reporter's word for an outcome means.
//
// Anything not exactly `passed`, `failed` or `skipped` used to be stored as
// passed, so a crashed test reported as `error` was a green row in its history.

import { describe, expect, test } from 'bun:test'
import { resultOf } from '../../app/Actions/Tests/ingest'

describe('a reported result', () => {
  test('every way of saying a test did not pass is a failure', () => {
    for (const word of ['failed', 'fail', 'failure', 'error', 'errored', 'broken', 'crashed', 'timedout', 'timed_out', 'FAILED', ' Error '])
      expect(resultOf(word)).toBe('failed')
  })

  test('the ways of saying it passed, or did not run', () => {
    for (const word of ['passed', 'pass', 'success', 'ok'])
      expect(resultOf(word)).toBe('passed')
    for (const word of ['skipped', 'skip', 'pending', 'todo', 'ignored'])
      expect(resultOf(word)).toBe('skipped')
  })

  test('a word that means nothing, or none at all, is never a pass', () => {
    for (const word of ['', 'unknown', 'green', '1', undefined, null, 0])
      expect(resultOf(word)).toBeNull()
  })
})
