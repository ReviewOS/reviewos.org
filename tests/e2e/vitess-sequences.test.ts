// Where each Vitess sequence starts, read off a schema that is in use.
//
// The keyspace layout is computed from a live MySQL schema, and that schema
// already holds rows. Sequences seeded at 1 would hand the first insert after
// the move an id that exists - on a sharded table, silently, since the
// duplicate lands on another shard. So the plan reads `MAX(id)` per table and
// the sequence DDL starts past it.
//
// Its own database, created and dropped by name, because these tables are a
// stand-in for the schema rather than the schema.

import type { Connection } from '../../app/Actions/Database/engineMigration'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { connect } from '../../app/Actions/Database/engineMigration'
import { planKeyspaces, sequenceTables } from '../../app/Actions/Database/vitess'
import { adminDatabase, connectionFor } from '../helpers/dialect'

const DATABASE = 'reviewos_vitess_sequence_test'
const TARGET: Connection = { ...connectionFor('mysql'), database: DATABASE }

let available = false

beforeAll(async () => {
  try {
    const admin = connect({ ...TARGET, database: adminDatabase('mysql') })
    await admin.unsafe(`DROP DATABASE IF EXISTS \`${DATABASE}\``)
    await admin.unsafe(`CREATE DATABASE \`${DATABASE}\` CHARACTER SET utf8mb4`)
    await admin.close()

    const sql = connect(TARGET)
    await sql.unsafe('CREATE TABLE `repositories` (`id` bigint PRIMARY KEY auto_increment, `name` varchar(40))')
    await sql.unsafe('CREATE TABLE `pull_requests` (`id` bigint PRIMARY KEY auto_increment, `repository_id` bigint, CONSTRAINT `pr_repo` FOREIGN KEY (`repository_id`) REFERENCES `repositories`(`id`))')
    await sql.unsafe('CREATE TABLE `review_threads` (`id` bigint PRIMARY KEY auto_increment, `pull_request_id` bigint, CONSTRAINT `rt_pr` FOREIGN KEY (`pull_request_id`) REFERENCES `pull_requests`(`id`))')
    await sql.unsafe('INSERT INTO `repositories` (`id`, `name`) VALUES (7, \'a\'), (19, \'b\')')
    await sql.unsafe('INSERT INTO `pull_requests` (`id`, `repository_id`) VALUES (300, 7), (4811, 19)')
    await sql.close()

    available = true
  }
  catch (error) {
    console.warn(`[vitess-sequences] skipping, no MySQL: ${error instanceof Error ? error.message : String(error)}`)
  }
}, 60_000)

afterAll(async () => {
  if (!available)
    return

  const admin = connect({ ...TARGET, database: adminDatabase('mysql') })
  await admin.unsafe(`DROP DATABASE IF EXISTS \`${DATABASE}\``).catch(() => {})
  await admin.close().catch(() => {})
}, 60_000)

describe('the sequences for a populated schema', () => {
  test('start past the highest id each table holds', async () => {
    if (!available)
      return

    const plan = await planKeyspaces(TARGET)

    expect(plan.nextIds?.repositories).toBe(20)
    expect(plan.nextIds?.pull_requests).toBe(4812)
    // Owed a shard key and empty so far: nothing to collide with.
    expect(plan.nextIds?.review_threads).toBe(1)

    const pulls = sequenceTables(plan).find(statement => statement.includes('`pull_requests_seq`'))!
    expect(pulls).toContain('VALUES (0, 4812, 1000)')
  }, 60_000)
})
