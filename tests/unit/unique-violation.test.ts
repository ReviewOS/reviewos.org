import { describe, expect, test } from 'bun:test'
import { isUniqueViolation } from '../../app/Actions/Support/unique'

/**
 * A unique violation is "somebody else wrote it first", which several write
 * paths treat as success or retry on. Anything else in MySQL's integrity class
 * shares its SQLSTATE, and must not be mistaken for it.
 */
describe('telling a unique violation from other failures', () => {
  test('both engines\' spellings of a duplicate', () => {
    expect(isUniqueViolation(Object.assign(new Error('Duplicate entry \'1-x\' for key \'run_metadata_run_key_unique\''), { errno: 1062, sqlState: '23000' }))).toBe(true)
    expect(isUniqueViolation(Object.assign(new Error('x'), { code: 'ER_DUP_ENTRY' }))).toBe(true)
    expect(isUniqueViolation(Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' }))).toBe(true)
  })

  test('not a missing parent, an empty column, or a value too long', () => {
    expect(isUniqueViolation(Object.assign(new Error('Cannot add or update a child row: a foreign key constraint fails'), { errno: 1452, sqlState: '23000' }))).toBe(false)
    expect(isUniqueViolation(Object.assign(new Error('Column \'key\' cannot be null'), { errno: 1048, sqlState: '23000' }))).toBe(false)
    expect(isUniqueViolation(Object.assign(new Error('Data too long for column \'key\' at row 1'), { errno: 1406, sqlState: '22001' }))).toBe(false)
    expect(isUniqueViolation(new Error('Connection refused'))).toBe(false)
  })
})
