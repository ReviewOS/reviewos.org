// Sub-second timestamps through the engine migration.
//
// The copy read every timestamp as text cut at whole seconds, on both sides,
// and hashed that text. So a target that could hold microseconds was handed
// none, and the report - comparing two equally truncated strings - called the
// loss a match. Now the copy carries as many digits as both columns hold and
// names the columns where the target holds fewer.
//
// MySQL to MySQL, in two databases of its own: the precision rule is the same
// whichever engines are at the ends, and this keeps the test on the one engine
// the suite is guaranteed to have.

import type { Connection } from '../../app/Actions/Database/engineMigration'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { connect, describeMigration, migrateEngine } from '../../app/Actions/Database/engineMigration'
import { adminDatabase, connectionFor } from '../helpers/dialect'

const SOURCE: Connection = { ...connectionFor('mysql'), database: 'reviewos_precision_source' }
const TARGET: Connection = { ...connectionFor('mysql'), database: 'reviewos_precision_target' }
const TABLE = 'precision_probe'

let available = false

beforeAll(async () => {
  try {
    const admin = connect({ ...SOURCE, database: adminDatabase('mysql') })
    for (const database of [SOURCE.database, TARGET.database]) {
      await admin.unsafe(`DROP DATABASE IF EXISTS \`${database}\``)
      await admin.unsafe(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)
    }
    await admin.close()

    const source = connect(SOURCE)
    await source.unsafe(`CREATE TABLE \`${TABLE}\` (\`id\` bigint PRIMARY KEY auto_increment, \`fine\` datetime(6), \`coarse\` datetime(6))`)
    await source.unsafe(`INSERT INTO \`${TABLE}\` (\`fine\`, \`coarse\`) VALUES ('2026-01-02 03:04:05.123456', '2026-01-02 03:04:05.987654')`)
    await source.close()

    const target = connect(TARGET)
    // `fine` can keep every digit; `coarse` keeps none.
    await target.unsafe(`CREATE TABLE \`${TABLE}\` (\`id\` bigint PRIMARY KEY auto_increment, \`fine\` datetime(6), \`coarse\` datetime)`)
    await target.close()

    available = true
  }
  catch (error) {
    console.warn(`[engine-migration-precision] skipping, no MySQL: ${error instanceof Error ? error.message : String(error)}`)
  }
}, 60_000)

afterAll(async () => {
  if (!available)
    return

  const admin = connect({ ...SOURCE, database: adminDatabase('mysql') })
  for (const database of [SOURCE.database, TARGET.database])
    await admin.unsafe(`DROP DATABASE IF EXISTS \`${database}\``).catch(() => {})
  await admin.close().catch(() => {})
}, 60_000)

describe('fractional seconds', () => {
  test('arrive whole where the target can hold them, and are named where it cannot', async () => {
    if (!available)
      return

    const report = await migrateEngine({ from: SOURCE, to: TARGET, truncate: true })
    const probe = report.tables.find(one => one.table === TABLE)

    expect(probe?.ok).toBe(true)
    expect(probe?.narrowed).toEqual(['coarse'])
    expect(describeMigration(report).join('\n')).toContain(`${TABLE}: coarse`)

    const target = connect(TARGET)
    const rows = await target.unsafe(`SELECT DATE_FORMAT(\`fine\`, '%Y-%m-%d %H:%i:%s.%f') AS fine, DATE_FORMAT(\`coarse\`, '%Y-%m-%d %H:%i:%s') AS coarse FROM \`${TABLE}\``) as Array<{ fine: string, coarse: string }>
    await target.close()

    expect(String(rows[0]?.fine)).toBe('2026-01-02 03:04:05.123456')
    // Cut, not rounded: the digits are dropped before the value is written,
    // so the target never gets the chance to round .987654 up a second.
    expect(String(rows[0]?.coarse)).toBe('2026-01-02 03:04:05')
  }, 60_000)
})
