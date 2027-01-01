/**
 * The case-insensitive filters against PostgreSQL: `_`, `%` and `\` in what
 * the user typed are text, not wildcards (real test database).
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { containsIgnoreCase, equalsIgnoreCase } from '@/lib/case-insensitive'
import { db } from '@/lib/db'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const PROJECT = 'case-insensitive-project'
const NAMES = ['a_b', 'axb', 'Half 50% off', 'Half 500 off', 'back\\slash']

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT } })
}

beforeAll(async () => {
  await cleanup()
  await db.project.create({ data: { id: PROJECT, name: 'Case', key: 'CASEI' } })
  await db.label.createMany({
    data: NAMES.map((name) => ({ name, color: '#123456', projectId: PROJECT })),
  })
})
afterAll(cleanup)

const found = async (name: object) =>
  (await db.label.findMany({ where: { projectId: PROJECT, name }, orderBy: { name: 'asc' } })).map(
    (label) => label.name,
  )

describe('equalsIgnoreCase', () => {
  it('matches the name exactly, whatever its case', async () => {
    expect(await found(equalsIgnoreCase('A_B'))).toEqual(['a_b'])
    expect(await found(equalsIgnoreCase('a%b'))).toEqual([])
    expect(await found(equalsIgnoreCase('BACK\\SLASH'))).toEqual(['back\\slash'])
  })
})

describe('containsIgnoreCase', () => {
  it('finds the text as typed', async () => {
    expect(await found(containsIgnoreCase('half'))).toEqual(['Half 50% off', 'Half 500 off'])
    expect(await found(containsIgnoreCase('50%'))).toEqual(['Half 50% off'])
    expect(await found(containsIgnoreCase('_'))).toEqual(['a_b'])
    expect(await found(containsIgnoreCase('%'))).toEqual(['Half 50% off'])
  })

  it('takes a backslash as text, at the end too', async () => {
    expect(await found(containsIgnoreCase('\\'))).toEqual(['back\\slash'])
    expect(await found(containsIgnoreCase('back\\'))).toEqual(['back\\slash'])
  })
})
