// Concurrency groups: which runs may exist at once.
//
// This is the key the roadmap names Gitea for accepting and ignoring, which is
// how a workflow that depends on it looks like it works. The group is a
// template, so everything here is about resolving one against the event that
// started the run - and about what to do when it cannot be resolved, which is
// the case where being wrong cancels somebody's build.

import { describe, expect, test } from 'bun:test'
import { cancelsInProgress, fillGroup, resolveGroup } from '../../app/Actions/Workflow/concurrency'
import { concurrencyFrom, parseWorkflow } from '../../app/Actions/Workflow/parse'

const push = {
  workflow: 'CI',
  eventName: 'push',
  ref: 'refs/heads/main',
  sha: 'abc123',
}

const pullRequest = {
  workflow: 'CI',
  eventName: 'pull_request',
  ref: 'refs/pull/12/head',
  sha: 'def456',
  headRef: 'feature/thing',
  baseRef: 'main',
  number: 12,
}

describe('resolving a group', () => {
  test('a literal group is itself', () => {
    expect(resolveGroup('deploy-production', push)).toBe('deploy-production')
  })

  /*
   * `${{ github.workflow }}-${{ github.run_id }}` is how a workflow says every
   * run is its own group. The run's id does not exist when its group is
   * resolved, and substituting an empty string made the group `CI-` for every
   * run - so under `cancel-in-progress` each run cancelled the one before it.
   */
  test('a group naming the run itself is no group until the run exists', () => {
    expect(resolveGroup('${{ github.workflow }}-${{ github.run_id }}', push)).toBeNull()
    expect(resolveGroup('${{ format(\'{0}-{1}\', github.workflow, github.run_id) }}', push)).toBeNull()
    expect(resolveGroup('${{ github.head_ref || github.run_id }}', push)).toBeNull()
  })

  test('and is that run\'s own group once it does, as a job\'s group is', () => {
    expect(resolveGroup('${{ github.workflow }}-${{ github.run_id }}', { ...push, runId: 42 })).toBe('CI-42')
    expect(resolveGroup('${{ github.head_ref || github.run_id }}', { ...push, runId: 42 })).toBe('42')
  })

  test('the common template resolves against the event', () => {
    // `${{ github.workflow }}-${{ github.ref }}` is the group in most
    // repositories that use one at all.
    expect(resolveGroup('${{ github.workflow }}-${{ github.ref }}', push)).toBe('CI-refs/heads/main')
  })

  test('and ref_name is the branch without its refs/heads prefix', () => {
    expect(resolveGroup('${{ github.ref_name }}', push)).toBe('main')
    expect(resolveGroup('${{ github.ref_name }}', { ...push, ref: 'refs/tags/v1.0.0' })).toBe('v1.0.0')
  })

  test('a pull request can group on its head branch or its number', () => {
    expect(resolveGroup('pr-${{ github.head_ref }}', pullRequest)).toBe('pr-feature/thing')
    expect(resolveGroup('pr-${{ github.event.pull_request.number }}', pullRequest)).toBe('pr-12')
  })

  test('no concurrency means no group', () => {
    expect(resolveGroup(null, push)).toBeNull()
    expect(resolveGroup('', push)).toBeNull()
    expect(resolveGroup('   ', push)).toBeNull()
  })

  /*
   * The case that decides whether this feature is safe to ship.
   *
   * An expression this cannot resolve - a function call, a fallback, a secret -
   * would otherwise leave the same literal text for every run of the workflow,
   * grouping runs that should be independent. Under `cancel-in-progress` that
   * cancels somebody's build. Grouping too little only wastes runners, so no
   * group is the answer.
   */
  test('an expression that cannot be resolved is no group at all', () => {
    // A name this side does not have is not a group. `inputs` belongs to a
    // dispatch and `secrets` is never readable here at all.
    expect(resolveGroup('${{ inputs.environment }}', push)).toBeNull()
    expect(resolveGroup('deploy-${{ secrets.SOMETHING }}', push)).toBeNull()
    expect(resolveGroup('${{ hashFiles(\'**/lock\') }}', push)).toBeNull()
  })

  /*
   * The fallback idiom, which the closed substitution table could not do and
   * the expression engine can: a pull request groups on its source branch, a
   * push on its ref.
   */
  test('and the fallback idiom resolves, now that expressions are evaluated', () => {
    expect(resolveGroup('${{ github.head_ref || github.ref }}', push)).toBe('refs/heads/main')
    expect(resolveGroup('${{ github.head_ref || github.ref }}', pullRequest)).toBe('feature/thing')
  })

  test('and a partly resolvable one is too, rather than half a group', () => {
    expect(resolveGroup('${{ github.workflow }}-${{ hashFiles("**/lock") }}', push)).toBeNull()
  })

  /*
   * Actions does not namespace a group by event, and people rely on that:
   * `group: ${{ github.ref }}` is written to stop a branch's push run and its
   * pull request run from both running. Adding the event name would be a
   * reasonable-looking change that quietly breaks the most common group there
   * is.
   */
  test('the same group string from two events is the same group', () => {
    const fromPush = resolveGroup('${{ github.workflow }}', push)
    const fromPull = resolveGroup('${{ github.workflow }}', pullRequest)

    expect(fromPush).toBe(fromPull)
  })

  test('a very long group is truncated rather than refused', () => {
    expect(resolveGroup('x'.repeat(900), push)).toHaveLength(500)
  })
})

describe('filling a template', () => {
  test('leaves unknown references exactly as written', () => {
    expect(fillGroup('${{ github.workflow }}/${{ github.actor }}', push)).toBe('CI/${{ github.actor }}')
  })

  test('and tolerates the spacing people actually write', () => {
    expect(fillGroup('${{github.ref}}', push)).toBe('refs/heads/main')
    expect(fillGroup('${{   github.ref   }}', push)).toBe('refs/heads/main')
  })

  test('an empty context value fills as empty rather than as the expression', () => {
    // A push has no head_ref. `pr-` is a worse group than `pr-feature`, but it
    // is an honest one, and `resolveGroup` only rejects what it could not
    // resolve at all.
    expect(fillGroup('pr-${{ github.head_ref }}', push)).toBe('pr-')
  })
})

describe('a job\'s own group', () => {
  /*
   * The case the workflow level cannot express: a workflow whose runs may
   * overlap, with one deployment job inside it that must not.
   */
  test('resolves like the workflow\'s, against the same run', () => {
    expect(resolveGroup('deploy-${{ github.ref_name }}', push)).toBe('deploy-main')
  })

  test('and a matrix combination is available to it', () => {
    // Without this, a matrix job whose group names none of its values puts
    // every combination in one group - and under `cancel-in-progress` they
    // cancel each other. Actions behaves the same way and does not withhold
    // the values, so neither does this.
    const combination = { ...push, matrix: { node: 20, os: 'ubuntu' } }

    expect(resolveGroup('build-${{ matrix.node }}', combination)).toBe('build-20')
    expect(resolveGroup('build-${{ matrix.os }}-${{ matrix.node }}', combination)).toBe('build-ubuntu-20')
  })

  test('a group naming no matrix value is one group for every combination', () => {
    // Not a bug to fix here: it is what the file asked for, and what Actions
    // does. Worth a test so nobody "fixes" it by namespacing silently.
    const one = resolveGroup('build', { ...push, matrix: { node: 20 } })
    const two = resolveGroup('build', { ...push, matrix: { node: 22 } })

    expect(one).toBe(two)
  })

  test('a matrix reference with no matrix is no group at all', () => {
    /*
     * A job with no matrix cannot resolve `matrix.node`, so the expression
     * stays unresolved and the rule above applies: no group. Grouping every run
     * of that job under the literal `build-${{ matrix.node }}` would cancel
     * builds that have nothing to do with each other, which is the direction
     * this deliberately fails away from.
     */
    expect(resolveGroup('build-${{ matrix.node }}', push)).toBeNull()
  })
})

/*
 * `cancel-in-progress` as an expression, which is how the hq.training CI
 * writes it: cancel a pull request's stale run, but never a push to main
 * mid-deploy. Only a literal `true` used to count, so this cancelled nothing.
 */
const HQ_TRAINING = `name: CI
on: [push, pull_request]
concurrency:
  group: \${{ github.workflow }}-\${{ github.head_ref || github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: bun test
`

describe('reading cancel-in-progress', () => {
  test('a literal is a literal, quoted or not', () => {
    expect(concurrencyFrom({ group: 'g', 'cancel-in-progress': true })).toEqual({ group: 'g', cancelInProgress: true, cancelInProgressExpression: null })
    expect(concurrencyFrom({ group: 'g', 'cancel-in-progress': 'true' })).toEqual({ group: 'g', cancelInProgress: true, cancelInProgressExpression: null })
    expect(concurrencyFrom({ group: 'g', 'cancel-in-progress': false })).toEqual({ group: 'g', cancelInProgress: false, cancelInProgressExpression: null })
    expect(concurrencyFrom('g')).toEqual({ group: 'g', cancelInProgress: false, cancelInProgressExpression: null })
  })

  test('an expression is kept as written, to be answered per run', () => {
    const parsed = parseWorkflow(HQ_TRAINING, '.github/workflows/ci.yml')

    expect(parsed.errors).toEqual([])
    expect(parsed.workflow?.concurrency).toEqual({
      group: '${{ github.workflow }}-${{ github.head_ref || github.ref }}',
      cancelInProgress: false,
      cancelInProgressExpression: '${{ github.event_name == \'pull_request\' }}',
    })
  })

  test('and on a job too', () => {
    const job = parseWorkflow(
      'on: push\njobs:\n  deploy:\n    runs-on: x\n    concurrency:\n      group: deploy\n      cancel-in-progress: ${{ github.ref != \'refs/heads/main\' }}\n    steps:\n      - run: make deploy\n',
      '.github/workflows/deploy.yml',
    ).workflow?.jobs[0]

    expect(job?.concurrency?.cancelInProgressExpression).toBe('${{ github.ref != \'refs/heads/main\' }}')
  })
})

describe('answering cancel-in-progress at dispatch', () => {
  const expression = '${{ github.event_name == \'pull_request\' }}'

  test('the hq.training rule: a pull request cancels, a push does not', () => {
    expect(cancelsInProgress(false, expression, pullRequest)).toBe(true)
    expect(cancelsInProgress(false, expression, push)).toBe(false)
  })

  test('a literal answers for itself, in the shapes a database returns it', () => {
    expect(cancelsInProgress(true, null, push)).toBe(true)
    expect(cancelsInProgress('t', null, push)).toBe(true)
    expect(cancelsInProgress(1, null, push)).toBe(true)
    expect(cancelsInProgress(false, null, push)).toBe(false)
    expect(cancelsInProgress(null, '', push)).toBe(false)
  })

  test('the matrix and the inputs are readable, as they are for the group', () => {
    expect(cancelsInProgress(false, '${{ matrix.os == \'linux\' }}', { ...push, matrix: { os: 'linux' } })).toBe(true)
    expect(cancelsInProgress(false, '${{ inputs.fast }}', { ...push, eventName: 'workflow_dispatch', inputs: { fast: true } })).toBe(true)
  })

  test('a template that reads as true is true', () => {
    expect(cancelsInProgress(false, '${{ \'tr\' }}${{ \'ue\' }}', push)).toBe(true)
  })

  test('an expression that cannot be answered cancels nothing', () => {
    /*
     * The same direction as a group that cannot be resolved: not cancelling
     * wastes a runner on a stale commit, and cancelling wrongly stops somebody's
     * deploy halfway.
     */
    expect(cancelsInProgress(true, '${{ nonsense(1) }}', pullRequest)).toBe(false)
    expect(cancelsInProgress(false, '${{ steps.x.outputs.y == \'1\' }}', pullRequest)).toBe(false)
  })
})
