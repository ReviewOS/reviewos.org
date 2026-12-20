/**
 * Every pull request event the workflow listener handles is routed to it.
 *
 * `DispatchPullRequestRuns` listened for closed, merged and reopened, but the
 * event registry never routed them there and nothing emitted `pr:reopened` -
 * so `types: [closed]` never ran and the default `reopened` never did either.
 * A listener's `listensTo` is a claim; the registry is what makes it true.
 */
import { describe, expect, test } from 'bun:test'
import registry from '../../app/Events'
import listener from '../../app/Listeners/DispatchPullRequestRuns'

describe('the workflow listener', () => {
  test('is routed every event it says it listens to', () => {
    const routed = Object.entries(registry as Record<string, readonly string[]>)
      .filter(([, listeners]) => listeners.includes('DispatchPullRequestRuns'))
      .map(([event]) => event)

    const unrouted = (listener.listensTo as readonly string[]).filter(event => !routed.includes(event))

    expect(unrouted).toEqual([])
  })
})
