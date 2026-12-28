/**
 * A project's opt-in to unsigned webhooks survives a backup and restore, and
 * a backup from before the setting existed restores with it off (real test
 * database).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { exportDatabase } from '@/lib/database-export'
import { importDatabase } from '@/lib/database-import'
import { db } from '@/lib/db'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

async function wipe() {
  await db.projectMember.deleteMany()
  await db.role.deleteMany()
  await db.column.deleteMany()
  await db.project.deleteMany()
  await db.user.deleteMany()
  await db.systemSettings.deleteMany()
}

beforeEach(async () => {
  await wipe()
  await db.project.createMany({
    data: [
      { id: 'whbk-on', name: 'Opted in', key: 'WHBKON', acceptUnsignedWebhooks: true },
      { id: 'whbk-off', name: 'Default', key: 'WHBKOFF' },
    ],
  })
})

afterEach(wipe)

const optIn = async (id: string) =>
  (await db.project.findUniqueOrThrow({ where: { id } })).acceptUnsignedWebhooks

describe('importing a backup', () => {
  it('restores each project with the setting it was exported with', async () => {
    const data = await exportDatabase()

    expect((await importDatabase(data)).success).toBe(true)

    expect(await optIn('whbk-on')).toBe(true)
    expect(await optIn('whbk-off')).toBe(false)
  })

  it('does not opt a project in when the backup predates the setting', async () => {
    const data = await exportDatabase()
    for (const project of data.projects) {
      delete (project as { acceptUnsignedWebhooks?: boolean }).acceptUnsignedWebhooks
    }

    expect((await importDatabase(data)).success).toBe(true)

    expect(await optIn('whbk-on')).toBe(false)
    expect(await optIn('whbk-off')).toBe(false)
  })
})
