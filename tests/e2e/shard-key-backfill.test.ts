// Filling `repository_id` in batches, past rows that can never be filled.
//
// An orphan - a child whose parent was deleted, or whose parent has no key
// either - stays null however often the backfill runs. The batch used to be
// "the first N null rows", so once the lowest ids were all orphans every batch
// was those same orphans, moved nothing, and the loop stopped there with every
// fillable row above them still null. On an instance that had ever deleted a
// pull request, that was most of a table.
//
// Its own database on the MySQL the suite already uses, created and dropped by
// name here, because the tables are a stand-in rather than the schema.

import type { Connection } from '../../app/Actions/Database/engineMigration'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { connect } from '../../app/Actions/Database/engineMigration'
import { backfillTable } from '../../app/Actions/Database/shardKeyBackfill'
import { adminDatabase, connectionFor } from '../helpers/dialect'

const DATABASE = 'reviewos_backfill_test'
const TARGET: Connection = { ...connectionFor('mysql'), database: DATABASE }

let available = false

beforeAll(async () => {
  try {
    const admin = connect({ ...TARGET, database: adminDatabase('mysql') })
    await admin.unsafe(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.unsafe(`CREATE DATABASE \`${DATABASE}\` CHARACTER SET utf8mb4`)
    await admin.close()
    available = true
  }
  catch (error) {
    console.warn(`[shard-key-backfill] skipping, no MySQL: ${error instanceof Error ? error.message : String(error)}`)
  }
}, 60_000)

afterAll(async () => {
  if (!available)
    return

  const admin = connect({ ...TARGET, database: adminDatabase('mysql') })
  await admin.unsafe(`DROP DATABASE IF EXISTS \`${DATABASE}\``).catch(() => {})
  await admin.close().catch(() => {})
}, 60_000)

describe('the backfill', () => {
  test('fills every row a parent can fill, however many orphans come first', async () => {
    if (!available)
      return

    const sql = connect(TARGET)
    await sql.unsafe('CREATE TABLE `parents` (`id` bigint PRIMARY KEY, `repository_id` bigint)')
    await sql.unsafe('CREATE TABLE `children` (`id` bigint PRIMARY KEY auto_increment, `parent_id` bigint, `repository_id` bigint)')

    // Parent 1 has a key; parent 2 does not, and parent 3 does not exist.
    await sql.unsafe('INSERT INTO `parents` (`id`, `repository_id`) VALUES (1, 42), (2, NULL)')

    // Ten orphans at the lowest ids - more than three batches' worth - then
    // five rows that can be filled.
    const orphans = Array.from({ length: 10 }, (_, index) => `(${index % 2 === 0 ? 2 : 3}, NULL)`).join(', ')
    await sql.unsafe(`INSERT INTO \`children\` (\`parent_id\`, \`repository_id\`) VALUES ${orphans}`)
    await sql.unsafe('INSERT INTO `children` (`parent_id`, `repository_id`) VALUES (1, NULL), (1, NULL), (1, NULL), (1, NULL), (1, NULL)')
    await sql.close()

    const result = await backfillTable(TARGET, {
      table: 'children',
      hops: [{ table: 'parents', localKey: 'parent_id', parentKey: 'id' }],
    }, 3)

    expect(result.filled).toBe(5)
    expect(result.orphaned).toBe(10)

    const check = connect(TARGET)
    const rows = await check.unsafe('SELECT COUNT(*) AS n FROM `children` WHERE `repository_id` = 42') as Array<{ n: unknown }>
    await check.close()

    expect(Number(rows[0]?.n)).toBe(5)
  }, 60_000)
})
