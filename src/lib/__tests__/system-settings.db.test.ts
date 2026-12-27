/**
 * Integration tests for the SystemSettings get-or-create path (real test database).
 *
 * The singleton row does not exist on a fresh database, and the first requests
 * that need it arrive together.
 */

import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import { getEmailSettings } from '@/lib/email/settings'
import {
  getSystemSettings,
  SYSTEM_SETTINGS_ID,
  updateSystemSettingsRow,
} from '@/lib/system-settings'

const CONCURRENCY = 8

describe('SystemSettings get-or-create', () => {
  beforeEach(async () => {
    await db.systemSettings.deleteMany()
  })

  it('creates the row with defaults when the table is empty', async () => {
    const settings = await getSystemSettings()

    expect(settings.id).toBe(SYSTEM_SETTINGS_ID)
    expect(settings.appName).toBe('PUNT')
    expect(await db.systemSettings.count()).toBe(1)
  })

  it('survives concurrent first lookups against an empty table', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: CONCURRENCY }, () => getSystemSettings()),
    )

    const failures = results.filter((r) => r.status === 'rejected')
    expect(failures).toEqual([])
    expect(await db.systemSettings.count()).toBe(1)
  })

  it('survives concurrent first lookups from different helpers', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: CONCURRENCY }, (_, i) =>
        i % 2 === 0 ? getSystemSettings() : getEmailSettings(),
      ),
    )

    const failures = results.filter((r) => r.status === 'rejected')
    expect(failures).toEqual([])
    expect(await db.systemSettings.count()).toBe(1)
  })

  it('does not overwrite existing values', async () => {
    await db.systemSettings.create({ data: { id: SYSTEM_SETTINGS_ID, appName: 'Custom' } })

    const settings = await getSystemSettings()

    expect(settings.appName).toBe('Custom')
  })

  it('survives a first write racing first lookups against an empty table', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: CONCURRENCY }, (_, i) =>
        i % 2 === 0 ? updateSystemSettingsRow({ appName: 'Renamed' }) : getSystemSettings(),
      ),
    )

    const failures = results.filter((r) => r.status === 'rejected')
    expect(failures).toEqual([])
    expect(await db.systemSettings.count()).toBe(1)
    expect((await getSystemSettings()).appName).toBe('Renamed')
  })
})
