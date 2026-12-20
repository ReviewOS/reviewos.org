// Every top-level path a person could not have as a profile.
//
// A handle is the first segment of a URL, and so is every page and every
// root-mounted route. A static view outranks `[owner]`, so a user whose handle
// matches one has a profile nobody can reach - and the list of names that must
// be refused was written by hand, so it fell behind: fourteen pages and routes
// had shipped without their names in it. These two tests derive the names from
// the tree instead, and fail the moment a new one lands unreserved.

import { describe, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { checkHandle, RESERVED_HANDLES } from '../../app/Actions/Identity/handles'
import { declaredRoutes } from '../helpers/declaredRoutes'

/** A segment a person could actually register, reserved list aside. */
function couldBeAHandle(segment: string): boolean {
  const check = checkHandle(segment)

  return check.ok || check.reason === 'reserved'
}

/**
 * Directories the renderer keeps for itself rather than serving.
 *
 * bun-plugin-stx skips these when it builds the page routes, so nothing is
 * reachable at `/layouts`.
 */
const RENDERER_DIRECTORIES = new Set(['layouts', 'components', 'partials'])

describe('the reserved handles', () => {
  test('include every top-level page', () => {
    const views = join(import.meta.dir, '../../resources/views')
    const missing: string[] = []

    for (const entry of readdirSync(views, { withFileTypes: true })) {
      const name = entry.isDirectory() ? entry.name : entry.name.replace(/\.stx$/, '')

      // `index` is `/` and `[owner]` is the profile itself.
      if (name === 'index' || name.startsWith('[') || name.startsWith('.') || RENDERER_DIRECTORIES.has(name))
        continue

      if (!entry.isDirectory() && !entry.name.endsWith('.stx'))
        continue

      if (couldBeAHandle(name) && !RESERVED_HANDLES.has(name))
        missing.push(name)
    }

    expect(missing).toEqual([])
  })

  test('include every segment a root-mounted route claims', async () => {
    const routes = await declaredRoutes()
    const missing = new Set<string>()

    for (const route of routes) {
      const segment = route.path.split('/').filter(Boolean)[0] ?? ''

      // A placeholder or a wildcard is the owner namespace or a catch-all,
      // not a name; `/api` is reserved and everything under it is the API.
      if (!segment || segment.includes('{') || segment.includes('*') || segment.startsWith(':'))
        continue

      if (couldBeAHandle(segment) && !RESERVED_HANDLES.has(segment))
        missing.add(segment)
    }

    expect([...missing].sort()).toEqual([])
  }, 120_000)
})
