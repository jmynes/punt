/**
 * A test run starts without the accounts an earlier, interrupted run left in
 * the test database (PUNT-465): see utils/leftover-test-data.ts.
 *
 * Runs against the real test database, in the sequential `db` project (it
 * empties the user and project tables, as the backup tests do).
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { isTestDatabaseUrl, removeLeftoverTestData } from './utils/leftover-test-data'

describe('removeLeftoverTestData()', () => {
  it('removes the users (administrators included), projects and counters a killed run left', async () => {
    // What a file leaves when it is killed before its afterAll
    await db.user.deleteMany({ where: { id: { startsWith: 'leftover465-' } } })
    await db.project.deleteMany({ where: { id: 'leftover465-project' } })
    await db.user.createMany({
      data: [
        { id: 'leftover465-admin', username: 'leftover465-admin', name: 'A', isSystemAdmin: true },
        { id: 'leftover465-user', username: 'leftover465-user', name: 'U' },
      ],
    })
    await db.project.create({
      data: {
        id: 'leftover465-project',
        name: 'Leftover',
        key: 'LEFTOVER465',
        roles: { create: [{ id: 'leftover465-role', name: 'Owner' }] },
        members: { create: [{ userId: 'leftover465-user', roleId: 'leftover465-role' }] },
      },
    })
    await db.rateLimit.create({
      data: { identifier: 'leftover465-user', endpoint: 'auth/reauth', count: 5 },
    })

    const removed = await removeLeftoverTestData(db, process.env.DATABASE_URL)

    expect(removed.users).toBeGreaterThanOrEqual(2)
    expect(removed.projects).toBeGreaterThanOrEqual(1)
    expect(removed.rateLimits).toBeGreaterThanOrEqual(1)
    // No stranger is left to be counted as "another active administrator"
    expect(await db.user.count()).toBe(0)
    expect(await db.project.count()).toBe(0)
    expect(await db.projectMember.count()).toBe(0)
    expect(await db.rateLimit.count()).toBe(0)
  })

  it('refuses a database that is not a test database, and deletes nothing', async () => {
    await db.user.create({
      data: { id: 'leftover465-kept', username: 'leftover465-kept', name: 'K' },
    })

    for (const url of [
      undefined,
      '',
      'not a url',
      'postgresql://u:p@localhost:5432/punt',
      'postgresql://u:p@localhost:5432/production?schema=punt_test',
      'postgresql://punt_test:p@punt_test.example.com:5432/app',
    ]) {
      await expect(removeLeftoverTestData(db, url)).rejects.toThrow(/not a test database/)
    }

    expect(await db.user.count({ where: { id: 'leftover465-kept' } })).toBe(1)
    await db.user.delete({ where: { id: 'leftover465-kept' } })
  })

  it('knows a test database by the name in its URL', () => {
    expect(isTestDatabaseUrl('postgresql://u:p@localhost:5432/punt_test')).toBe(true)
    expect(isTestDatabaseUrl('postgresql://u:p@localhost:5432/punt_test_465?sslmode=require')).toBe(
      true,
    )
    expect(isTestDatabaseUrl('postgresql://u:p@localhost:5432/punt')).toBe(false)
  })
})

describe('the global test setup', () => {
  it('cleans the test database before the first test', () => {
    const setup = readFileSync(path.resolve(__dirname, 'global-setup.ts'), 'utf8')
    const script = readFileSync(path.resolve(__dirname, 'clean-test-database.ts'), 'utf8')

    expect(setup).toContain('tsx src/__tests__/clean-test-database.ts')
    // After the schema is in place, so the tables it empties exist
    expect(setup.indexOf('clean-test-database.ts')).toBeGreaterThan(setup.indexOf('prisma db push'))
    expect(script).toContain('removeLeftoverTestData(')
  })
})
