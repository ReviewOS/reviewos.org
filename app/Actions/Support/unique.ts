/**
 * Whether a database error is a unique-index violation, in either engine.
 *
 * Postgres says SQLSTATE 23505 and "duplicate key"; MySQL says errno 1062,
 * `ER_DUP_ENTRY` and "Duplicate entry". MySQL's SQLSTATE for it is 23000, but
 * that state is the whole integrity class - a missing parent row (1452) and a
 * NOT NULL column left empty (1048) share it - so it is not matched on its own.
 * Treating those as "somebody else wrote it first" turned real failures into
 * silent successes, or, where the caller retried, into a loop.
 */
export function isUniqueViolation(error: unknown): boolean {
  const text = (error instanceof Error ? error.message : String(error ?? '')).toLowerCase()
  const fields = (error ?? {}) as { code?: unknown, sqlState?: unknown, errno?: unknown }

  return String(fields.sqlState ?? '') === '23505'
    || String(fields.code ?? '') === '23505'
    || String(fields.code ?? '') === 'ER_DUP_ENTRY'
    || Number(fields.errno) === 1062
    || text.includes('23505')
    || text.includes('duplicate key')
    || text.includes('duplicate entry')
}
