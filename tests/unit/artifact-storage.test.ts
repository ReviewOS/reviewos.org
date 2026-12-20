// The rules about a job's output files, without a disk or a database.
//
// Three of these decide whether an instance stays standing: where a digest
// lands on disk, what a name is allowed to do, and what happens when somebody
// uploads more than the instance can hold. The fourth - retention - decides
// whether a promise made at upload is one anybody can rely on.

import { describe, expect, test } from 'bun:test'
import {
  artifactName,
  collectedArtifactName,
  artifactPath,
  DEFAULT_RETENTION_DAYS,
  digestOf,
  expiresAt,
  isOrphaned,
  MAX_ARTIFACT_BYTES,
  MAX_RETENTION_DAYS,
  MAX_REQUEST_BODY_BYTES,
  MAX_RUN_ARTIFACT_BYTES,
  MAX_UPLOAD_ARTIFACT_BYTES,
  megabytes,
  withinCeilings,
} from '../../app/Actions/Artifact/storage'

const DIGEST = 'a'.repeat(64)

describe('where the bytes land', () => {
  test('the path is the digest, fanned out two levels', () => {
    // The fan-out keeps any one directory to a few thousand entries, which
    // matters on filesystems that walk a directory linearly to open a file.
    expect(artifactPath(DIGEST)).toBe(`storage/artifacts/aa/aa/${DIGEST}`)
  })

  /*
   * The check that makes the whole design safe. A path built from anything the
   * uploader controls is a write outside the directory waiting to happen, so
   * the only thing that ever reaches the filesystem is a digest - and a digest
   * is 64 hex characters or it is not a digest.
   */
  test('anything that is not a digest is refused rather than joined into a path', () => {
    for (const attempt of ['../../config/app.ts', '', 'aa', `${DIGEST}/x`, `${'z'.repeat(64)}`])
      expect(() => artifactPath(attempt)).toThrow()
  })

  test('a digest is read case-insensitively, because tools disagree about case', () => {
    expect(artifactPath(DIGEST.toUpperCase())).toBe(artifactPath(DIGEST))
  })

  test('identical bytes have identical digests, which is what makes a re-run free', () => {
    const bytes = new TextEncoder().encode('the same output')

    expect(digestOf(bytes)).toBe(digestOf(new TextEncoder().encode('the same output')))
    expect(digestOf(bytes)).not.toBe(digestOf(new TextEncoder().encode('different output')))
  })
})

describe('the name', () => {
  test('collected files retain the producing job identity', () => {
    expect(collectedArtifactName(42, 'out/report.txt')).toBe('job-42-out-report.txt')
    expect(collectedArtifactName(43, 'out/report.txt')).toBe('job-43-out-report.txt')
    expect(() => collectedArtifactName(0, 'out/report.txt')).toThrow()
  })

  test('long collected paths remain distinct and retain their file extension', () => {
    const one = collectedArtifactName(42, 'x'.repeat(400) + '/first/report.txt')
    const two = collectedArtifactName(42, 'x'.repeat(400) + '/second/report.txt')
    expect(one.length).toBeLessThanOrEqual(200)
    expect(two.length).toBeLessThanOrEqual(200)
    expect(one).not.toBe(two)
    expect(one.endsWith('report.txt')).toBe(true)
    expect(collectedArtifactName(42, 'x'.repeat(400) + '/first/report.txt')).toBe(one)
  })

  test('is kept close to what the uploader sent, because that is what they look for', () => {
    expect(artifactName('coverage.lcov')).toBe('coverage.lcov')
  })

  /*
   * Sanitised for readability rather than for safety - safety comes from the
   * name never reaching the filesystem. A path separator would still make a
   * confusing listing, so it goes.
   */
  test('loses path separators and control characters', () => {
    expect(artifactName('build/output.tar')).toBe('build-output.tar')
    expect(artifactName('a\u0000b')).toBe('ab')
  })

  test('an empty name is a name, not an error', () => {
    // The upload has already happened by the time this is decided, and losing
    // somebody's build output over a blank field would be a poor trade.
    expect(artifactName('')).toBe('artifact')
    expect(artifactName(null)).toBe('artifact')
  })

  test('and a very long one is cut rather than refused', () => {
    expect(artifactName('x'.repeat(500)).length).toBe(200)
  })
})

describe('the ceilings', () => {
  test('one artifact may not be larger than the per-artifact limit', () => {
    const verdict = withinCeilings(MAX_ARTIFACT_BYTES + 1, 0)

    expect(verdict.ok).toBe(false)
    // The number is in the message: a refusal a runner cannot act on becomes a
    // support question.
    expect((verdict as any).reason).toContain('at most')
  })

  /*
   * The per-run ceiling is not decoration. A per-artifact limit on its own is
   * walked around by a matrix of fifty jobs each uploading just under it, which
   * is not an attack - it is an ordinary build matrix.
   */
  test('and a run may not go past its own total however small each upload is', () => {
    const verdict = withinCeilings(1024, MAX_RUN_ARTIFACT_BYTES)

    expect(verdict.ok).toBe(false)
    expect((verdict as any).reason).toContain('A run may hold at most')
  })

  test('the limit is the one a request can actually carry, and says so', () => {
    /*
     * The store would hold 500 MB, but the server refuses any body over its
     * request limit before the upload action sees it - so promising the larger
     * number sent a runner a bare 413 with no reason.
     */
    expect(MAX_UPLOAD_ARTIFACT_BYTES).toBeLessThanOrEqual(MAX_REQUEST_BODY_BYTES)
    expect(MAX_UPLOAD_ARTIFACT_BYTES).toBeLessThanOrEqual(MAX_ARTIFACT_BYTES)

    const verdict = withinCeilings(MAX_REQUEST_BODY_BYTES + 1, 0)
    expect(verdict.ok).toBe(false)
    expect((verdict as any).reason).toContain('128 MB')
  })

  test('an empty body is refused as one', () => {
    expect(withinCeilings(0, 0).ok).toBe(false)
  })

  test('an ordinary upload is allowed', () => {
    expect(withinCeilings(5 * 1024 * 1024, 20 * 1024 * 1024).ok).toBe(true)
  })
})

describe('retention', () => {
  const now = new Date('2026-08-13T00:00:00.000Z')

  test('defaults to the instance policy when nobody asks', () => {
    const { at, days } = expiresAt({ now })

    expect(days).toBe(DEFAULT_RETENTION_DAYS)
    expect(at).toBe(new Date(now.getTime() + DEFAULT_RETENTION_DAYS * 86_400_000).toISOString())
  })

  test('honours a shorter request', () => {
    expect(expiresAt({ requestedDays: 7, now }).days).toBe(7)
  })

  /*
   * Clamped rather than refused. The bytes have already been uploaded by the
   * time this is decided, and throwing somebody's build output away over a
   * number they typed would be a poor trade for a policy they can read in the
   * response.
   */
  test('clamps a longer one instead of refusing the upload', () => {
    expect(expiresAt({ requestedDays: 10_000, now }).days).toBe(MAX_RETENTION_DAYS)
  })

  test('and respects an instance that has lowered its own maximum', () => {
    expect(expiresAt({ requestedDays: 90, maximumDays: 14, now }).days).toBe(14)
    expect(expiresAt({ maximumDays: 14, now }).days).toBe(14)
  })

  test('nonsense falls back to the default rather than to zero', () => {
    // Zero would mean an artifact that expired before the response was written.
    for (const asked of [0, -5, Number.NaN, null])
      expect(expiresAt({ requestedDays: asked as any, now }).days).toBe(DEFAULT_RETENTION_DAYS)
  })
})

describe('deleting a blob', () => {
  /*
   * Content addressing means one file backs many rows. Deleting the file when
   * one row expires would take the artifact out from under every other run that
   * produced identical bytes - which on a matrix is most of them.
   */
  test('only when the last row pointing at it has gone', () => {
    expect(isOrphaned(0)).toBe(true)
    expect(isOrphaned(1)).toBe(false)
  })
})

describe('sizes a person reads', () => {
  test('are in the units they think in', () => {
    expect(megabytes(1024)).toBe('1 KB')
    expect(megabytes(5 * 1024 * 1024)).toBe('5.0 MB')
    expect(megabytes(500 * 1024 * 1024)).toBe('500 MB')
    expect(megabytes(2 * 1024 * 1024 * 1024)).toBe('2 GB')
  })
})
