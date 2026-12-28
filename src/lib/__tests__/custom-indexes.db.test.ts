/**
 * `ensureCustomIndexes` (run by `pnpm db:push`) on a real database: it must
 * create the indexes, be safe to run again, and when existing rows make a
 * unique index impossible, say so and carry on instead of failing the push.
 *
 * Each test runs inside a transaction that is rolled back, so the indexes of
 * the shared test database are back in place when it ends.
 */

import { describe, expect, it, vi } from 'vitest'
import { ensureCustomIndexes } from '@/lib/custom-indexes'
import { db } from '@/lib/db'

class Rollback extends Error {}

type Tx = Parameters<Parameters<typeof db.$transaction>[0]>[0]

/** Run `body` in a transaction and roll everything back afterwards. */
async function rolledBack(body: (tx: Tx) => Promise<void>) {
  await db
    .$transaction(
      async (tx) => {
        await body(tx)
        throw new Rollback()
      },
      { timeout: 60_000, maxWait: 30_000 },
    )
    .catch((error) => {
      if (!(error instanceof Rollback)) throw error
    })
}

async function userIndexes(tx: Tx): Promise<string[]> {
  const rows = await tx.$queryRawUnsafe<Array<{ indexname: string }>>(
    `SELECT indexname FROM pg_indexes WHERE tablename = 'User' AND indexname LIKE 'User_%_lower_idx' ORDER BY 1`,
  )
  return rows.map((row) => row.indexname)
}

async function dropUserIndexes(tx: Tx) {
  await tx.$executeRawUnsafe(`DROP INDEX IF EXISTS "User_username_lower_idx"`)
  await tx.$executeRawUnsafe(`DROP INDEX IF EXISTS "User_email_lower_idx"`)
}

const silent = () => ({ info: vi.fn(), warn: vi.fn() })

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })

describe('ensureCustomIndexes', () => {
  it('creates every index and can be run again', async () => {
    await rolledBack(async (tx) => {
      await dropUserIndexes(tx)
      const log = silent()

      const first = await ensureCustomIndexes(tx, log)
      const second = await ensureCustomIndexes(tx, log)

      expect(first.skipped).toEqual([])
      expect(first.created).toEqual([
        'User_username_lower_idx',
        'User_email_lower_idx',
        'Sprint_projectId_number_key',
      ])
      expect(second).toEqual(first)
      expect(await userIndexes(tx)).toEqual(['User_email_lower_idx', 'User_username_lower_idx'])
      expect(log.warn).not.toHaveBeenCalled()
    })
  })

  it('reports usernames that differ only in case and skips that index', async () => {
    await rolledBack(async (tx) => {
      await dropUserIndexes(tx)
      await tx.user.createMany({
        data: [
          { username: 'CiDup-Bob', name: 'Bob' },
          { username: 'cidup-bob', name: 'bob' },
          { username: 'cidup-carol', name: 'Carol' },
        ],
      })
      const log = silent()

      const report = await ensureCustomIndexes(tx, log)

      expect(report.skipped).toEqual([
        { index: 'User_username_lower_idx', duplicates: [['CiDup-Bob', 'cidup-bob']] },
      ])
      // The other indexes are still created
      expect(report.created).toEqual(['User_email_lower_idx', 'Sprint_projectId_number_key'])
      expect(await userIndexes(tx)).toEqual(['User_email_lower_idx'])
      const warning = log.warn.mock.calls.map((call) => String(call[0])).join('\n')
      expect(warning).toContain('User_username_lower_idx')
      expect(warning).toContain('CiDup-Bob, cidup-bob')

      // Once the duplicate is gone, the next run creates the index
      await tx.user.deleteMany({ where: { username: 'cidup-bob' } })
      const retry = await ensureCustomIndexes(tx, silent())
      expect(retry.skipped).toEqual([])
      expect(await userIndexes(tx)).toEqual(['User_email_lower_idx', 'User_username_lower_idx'])
    })
  })

  it('reports email addresses that differ only in case and skips that index', async () => {
    await rolledBack(async (tx) => {
      await dropUserIndexes(tx)
      await tx.user.createMany({
        data: [
          { username: 'cidup-mail-1', name: 'One', email: 'CiDup@Example.com' },
          { username: 'cidup-mail-2', name: 'Two', email: 'cidup@example.com' },
          { username: 'cidup-mail-3', name: 'Three', email: null },
          { username: 'cidup-mail-4', name: 'Four', email: null },
        ],
      })
      const log = silent()

      const report = await ensureCustomIndexes(tx, log)

      expect(report.skipped).toEqual([
        { index: 'User_email_lower_idx', duplicates: [['CiDup@Example.com', 'cidup@example.com']] },
      ])
      expect(report.created).toContain('User_username_lower_idx')
      expect(await userIndexes(tx)).toEqual(['User_username_lower_idx'])
    })
  })

  it('lets several users have no email address', async () => {
    await rolledBack(async (tx) => {
      await ensureCustomIndexes(tx, silent())

      await tx.user.createMany({
        data: [
          { username: 'cidup-none-1', name: 'One', email: null },
          { username: 'cidup-none-2', name: 'Two', email: null },
        ],
      })

      expect(await tx.user.count({ where: { username: { startsWith: 'cidup-none-' } } })).toBe(2)
    })
  })
})
