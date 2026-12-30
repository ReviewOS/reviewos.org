import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dir, '../..')
const manifest = (path: string) => JSON.parse(readFileSync(resolve(root, path), 'utf8'))

test('the storage SDK is the one Stacks supplies, with its own parts', () => {
  // Bun honors overrides before dependencies, so a pin left here would hold
  // back the SDK, or one part of it, through every Stacks upgrade.
  const application = manifest('package.json')
  const parts = ['@stacksjs/ts-cloud', '@ts-cloud/core', '@ts-cloud/aws-types']
  for (const name of parts) {
    expect(application.dependencies[name]).toBeUndefined()
    expect(application.overrides[name]).toBeUndefined()
  }

  const installed = manifest('node_modules/@stacksjs/ts-cloud/package.json').version
  const wanted = manifest('node_modules/stacks/package.json').dependencies['@stacksjs/ts-cloud']
  expect(Bun.semver.satisfies(installed, wanted)).toBe(true)
  for (const name of parts)
    expect(manifest(`node_modules/${name}/package.json`).version).toBe(installed)
})
