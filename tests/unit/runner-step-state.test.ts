// What a runner's step report says the step came to.
//
// A report without a state was written as `succeeded` whatever its exit code
// said, and any string at all was accepted as a state. Both put a result on
// the run screen that the step never had.

import { describe, expect, test } from 'bun:test'
import { stepStateOf } from '../../app/Actions/Runner/report'

describe('a step report', () => {
  test('with no state and a non-zero exit failed', () => {
    expect(stepStateOf({ exitCode: 1 })).toBe('failed')
    expect(stepStateOf({ state: null as any, exitCode: 137 })).toBe('failed')
    expect(stepStateOf({ state: '' as any, exitCode: '2' as any })).toBe('failed')
  })

  test('with no state and a clean exit, or none, succeeded', () => {
    expect(stepStateOf({ exitCode: 0 })).toBe('succeeded')
    expect(stepStateOf({})).toBe('succeeded')
  })

  test('with a state it names is believed over the exit code', () => {
    // `continue-on-error` reports a step that exited 1 as succeeded.
    expect(stepStateOf({ state: 'succeeded', exitCode: 1 })).toBe('succeeded')
    expect(stepStateOf({ state: 'failed', exitCode: 0 })).toBe('failed')
    expect(stepStateOf({ state: 'skipped' })).toBe('skipped')
    expect(stepStateOf({ state: 'cancelled' })).toBe('cancelled')
  })

  test('with a state this instance does not know records nothing', () => {
    for (const state of ['error', 'passed', 'running', 'pending', 'SUCCEEDED', '<script>'])
      expect(stepStateOf({ state: state as any, exitCode: 0 })).toBeNull()
  })
})
