// What a generated job inherits from the job that uploaded it.
//
// The uploaded document says what to run, never where or with what. These are
// the settings that decide the second half, one rule each.

import { describe, expect, test } from 'bun:test'
import { inheritedSettings } from '../../app/Actions/Workflow/upload'

function read(stored: string | null): Record<string, unknown> {
  return stored === null ? {} : JSON.parse(stored)
}

describe('a generated job', () => {
  test('takes the parent\'s runner query, not its own', () => {
    expect(read(inheritedSettings({ agents: ['queue=production'] }, {}))).toEqual({})
    expect(read(inheritedSettings({ agents: ['queue=production'] }, { agents: ['queue=builds'] }))).toEqual({ agents: ['queue=builds'] })
  })

  test('cannot carry an environment or a plugin in by a stray key', () => {
    expect(read(inheritedSettings({ environment: 'production', plugins: [{ reference: 'x' }], retry: { automatic: 1 } }, {})))
      .toEqual({ retry: { automatic: 1 } })
  })

  test('narrows the parent\'s secrets and never widens them', () => {
    // Null is every secret in scope to the claim, so a document that names
    // none under a parent that named some inherits the parent's list.
    expect(read(inheritedSettings({}, { secrets: ['NPM_TOKEN'] }))).toEqual({ secrets: ['NPM_TOKEN'] })
    expect(read(inheritedSettings({ secrets: ['NPM_TOKEN', 'DEPLOY_KEY'] }, { secrets: ['NPM_TOKEN'] }))).toEqual({ secrets: ['NPM_TOKEN'] })
    expect(read(inheritedSettings({ secrets: ['DEPLOY_KEY'] }, { secrets: [] }))).toEqual({ secrets: [] })
    // A parent that named none had every secret, so naming some only narrows.
    expect(read(inheritedSettings({ secrets: ['NPM_TOKEN'] }, {}))).toEqual({ secrets: ['NPM_TOKEN'] })
  })
})
