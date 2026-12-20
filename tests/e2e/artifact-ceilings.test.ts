// Uploads that arrive together, against the real tables.
//
// Every rule about an artifact used to be a read followed by a write: is the
// name free, is there room in the run. Parallel uploads - a matrix finishing at
// once - all read the same answer and all wrote, so a run went past its
// ceiling, and a second upload of a name already taken was a 500 rather than
// the duplicate or the conflict it would have been told a moment later.
//
// A slow malware scanner holds each upload between its first look and its
// write, which is the window the race needs, every time rather than sometimes.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { storeArtifact } from '../../app/Actions/Artifact/store'
import { artifactPath, digestOf, MAX_RUN_ARTIFACT_BYTES } from '../../app/Actions/Artifact/storage'
import { dispatchPush } from '../../app/Actions/Workflow/dispatch'
import { syncWorkflowFile } from '../../app/Actions/Workflow/sync'

const created = { ownerId: 0, repositoryId: 0, handle: '', name: '', digests: [] as string[] }

let available = false
let db: any = null

function unique(prefix: string): string {
  return `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(5))).toString('hex')}`
}

const CI = `name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: build
`

/** A scanner that finds nothing, slowly. */
const slowScanner = {
  scanBytes: async () => {
    await Bun.sleep(100)
    return { clean: true as const }
  },
}

/** Bytes nobody else has, so their blob is this test's to remove. */
function bytes(size: number): Uint8Array {
  const random = crypto.getRandomValues(new Uint8Array(size))
  created.digests.push(digestOf(random))
  return random
}

async function freshRun(): Promise<number> {
  const sha = Buffer.from(crypto.getRandomValues(new Uint8Array(20))).toString('hex')
  const result = await dispatchPush({ repositoryId: created.repositoryId, event: { ref: 'refs/heads/main' }, headSha: sha })
  return result.created[0]!
}

beforeAll(async () => {
  try {
    const { injectGlobalAutoImports } = await import('@stacksjs/server')
    await injectGlobalAutoImports()
    db = (globalThis as any).db
    await db.selectFrom('users').select(['id']).limit(1).execute()

    created.handle = unique('art')
    const owner: any = await db
      .insertInto('users')
      .values({ name: 'Artifact Ceilings', email: `${created.handle}@example.com`, handle: created.handle, password: 'x' })
      .returning(['id'])
      .executeTakeFirst()
    created.ownerId = Number(owner?.id)

    created.name = unique('repo')
    const repository: any = await db
      .insertInto('repositories')
      .values({
        owner_type: 'user',
        owner_id: created.ownerId,
        name: created.name,
        visibility: 'public',
        default_branch: 'main',
        disk_path: `${created.handle}/${created.name}.git`,
      })
      .returning(['id'])
      .executeTakeFirst()
    created.repositoryId = Number(repository?.id)

    await syncWorkflowFile({ repositoryId: created.repositoryId, ownerType: 'user', ownerId: created.ownerId, path: '.github/workflows/ci.yml', source: CI, sha: 'a'.repeat(40) })

    available = true
  }
  catch (error) {
    console.warn(`[artifact-ceilings] skipping: ${error instanceof Error ? error.message : String(error)}`)
    available = false
  }
}, 120_000)

afterAll(async () => {
  try {
    if (created.repositoryId)
      await db.deleteFrom('repositories').where('id', '=', created.repositoryId).execute()
    if (created.ownerId)
      await db.deleteFrom('users').where('id', '=', created.ownerId).execute()
  }
  catch { /* the next run uses fresh names */ }

  for (const digest of created.digests) {
    try { rmSync(artifactPath(digest), { force: true }) }
    catch { /* a file under storage */ }
  }
})

describe('uploads that arrive together', () => {
  test('cannot take a run past its ceiling between them', async () => {
    if (!available)
      return

    const runId = await freshRun()

    // A run all but full, held by a row rather than by two gigabytes of bytes.
    await db.insertInto('workflow_artifacts').values({
      workflow_run_id: runId,
      repository_id: created.repositoryId,
      name: 'almost-everything',
      digest: 'f'.repeat(64),
      size_bytes: MAX_RUN_ARTIFACT_BYTES - 1500,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    }).execute()

    // Each fits on its own; the two together do not.
    const outcomes = await Promise.all([
      storeArtifact({ runId, repositoryId: created.repositoryId, name: 'one', bytes: bytes(1000), malwareScanner: slowScanner }),
      storeArtifact({ runId, repositoryId: created.repositoryId, name: 'two', bytes: bytes(1000), malwareScanner: slowScanner }),
    ])

    expect(outcomes.filter(outcome => outcome.ok).length).toBe(1)
    const refused = outcomes.find(outcome => !outcome.ok) as any
    expect(refused.status).toBe(413)
  }, 30_000)

  test('under one name are a duplicate or a conflict, never a failure', async () => {
    if (!available)
      return

    const runId = await freshRun()
    const same = bytes(64)

    const twins = await Promise.all([
      storeArtifact({ runId, repositoryId: created.repositoryId, name: 'report', bytes: same, malwareScanner: slowScanner }),
      storeArtifact({ runId, repositoryId: created.repositoryId, name: 'report', bytes: same, malwareScanner: slowScanner }),
    ])

    expect(twins.every(outcome => outcome.ok)).toBe(true)
    expect(twins.filter(outcome => outcome.ok && outcome.duplicate).length).toBe(1)

    const rivals = await Promise.all([
      storeArtifact({ runId, repositoryId: created.repositoryId, name: 'binary', bytes: bytes(64), malwareScanner: slowScanner }),
      storeArtifact({ runId, repositoryId: created.repositoryId, name: 'binary', bytes: bytes(64), malwareScanner: slowScanner }),
    ])

    expect(rivals.filter(outcome => outcome.ok).length).toBe(1)
    expect((rivals.find(outcome => !outcome.ok) as any).status).toBe(409)
  }, 30_000)
})
