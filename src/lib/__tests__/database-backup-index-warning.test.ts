/**
 * What an import writes to the server log when accounts collide: the index
 * that is missing, never the usernames and email addresses themselves.
 */

import { afterEach, expect, it, vi } from 'vitest'
import { exportDatabase } from '@/lib/database-export'
import { importDatabase } from '@/lib/database-import'

vi.mock('@/lib/custom-indexes', () => ({
  ensureCustomIndexes: vi.fn(async (_db: unknown, log: { warn: (message: string) => void }) => {
    log.warn('Skipped index User_email_lower_idx: Ada@example.com, ada@example.com')
    return {
      created: [],
      skipped: [
        { index: 'User_email_lower_idx', duplicates: [['Ada@example.com', 'ada@example.com']] },
      ],
    }
  }),
}))

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })
afterEach(() => vi.restoreAllMocks())

it('names the skipped index and how to see the accounts, not the accounts', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

  await importDatabase(await exportDatabase())

  const logged = warn.mock.calls.flat().join('\n')
  expect(logged).toContain('User_email_lower_idx')
  expect(logged).toContain('pnpm db:indexes')
  expect(logged).not.toContain('ada@example.com')
})
