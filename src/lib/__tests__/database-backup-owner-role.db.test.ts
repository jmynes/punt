/**
 * A backup from a version in which the Owner role could be renamed restores
 * to projects that have an Owner (real test database).
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { exportDatabase } from '@/lib/database-export'
import { importDatabase } from '@/lib/database-import'
import { db } from '@/lib/db'
import { createDefaultRolesForProject } from '@/lib/permissions/create-default-roles'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

async function wipe() {
  await db.projectMember.deleteMany()
  await db.role.deleteMany()
  await db.project.deleteMany()
  await db.user.deleteMany()
  await db.systemSettings.deleteMany()
}

beforeEach(wipe)
afterEach(wipe)

it('importing a backup gives a renamed Owner role its name back', async () => {
  await db.project.create({ data: { id: 'ownbk', name: 'Renamed', key: 'OWNBK' } })
  const roles = await createDefaultRolesForProject('ownbk')
  const ownerRoleId = roles.get('Owner') as string
  await db.role.update({ where: { id: ownerRoleId }, data: { name: 'Captain' } })
  const data = await exportDatabase()

  expect((await importDatabase(data)).success).toBe(true)

  expect((await db.role.findUnique({ where: { id: ownerRoleId } }))?.name).toBe('Owner')
  expect(await db.role.count({ where: { projectId: 'ownbk' } })).toBe(3)
})
