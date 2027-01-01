/**
 * Integration tests for role positions when a custom role is deleted
 * (real test database, auth mocked).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const PROJECT_ID = 'role-positions-test-project'
const PROJECT_KEY = 'RPOS'
const USER_ID = 'role-positions-test-user'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'role-positions-test-user', name: 'Tester' }),
  requireProjectByKey: vi.fn().mockResolvedValue('role-positions-test-project'),
  requirePermission: vi.fn().mockResolvedValue(undefined),
}))

import { DELETE } from '../[roleId]/route'
import { POST as REORDER } from '../reorder/route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const roleId = (name: string) => `role-positions-${name.toLowerCase()}`

async function seedRoles(roles: Array<[name: string, position: number, isDefault?: boolean]>) {
  await db.role.createMany({
    data: roles.map(([name, position, isDefault = false]) => ({
      id: roleId(name),
      name,
      position,
      isDefault,
      projectId: PROJECT_ID,
    })),
  })
}

async function deleteRole(name: string) {
  const response = await DELETE(new Request('http://localhost/api', { method: 'DELETE' }), {
    params: Promise.resolve({ projectId: PROJECT_KEY, roleId: roleId(name) }),
  })
  return { status: response.status, body: await response.json() }
}

async function reorderRoles(names: string[]) {
  const response = await REORDER(
    new Request('http://localhost/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roleIds: names.map(roleId) }),
    }),
    { params: Promise.resolve({ projectId: PROJECT_KEY }) },
  )
  return { status: response.status, body: await response.json() }
}

/** Role names with their positions, in display order. */
async function positions() {
  const roles = await db.role.findMany({
    where: { projectId: PROJECT_ID },
    select: { name: true, position: true },
    orderBy: { position: 'asc' },
  })
  return roles.map((role) => [role.name, role.position])
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT_ID } })
  await db.user.deleteMany({ where: { id: USER_ID } })
}

describe('role positions after deleting a role', () => {
  beforeEach(async () => {
    await cleanup()
    await db.user.create({
      // A system admin: not bound by rank (see members-admin-bounds.db.test.ts)
      data: {
        id: USER_ID,
        username: 'role-positions-tester',
        name: 'Tester',
        passwordHash: 'x',
        isSystemAdmin: true,
      },
    })
    await db.project.create({ data: { id: PROJECT_ID, name: 'Role positions', key: PROJECT_KEY } })
  })

  afterEach(cleanup)

  it('closes the gap the deleted role leaves', async () => {
    // A custom role dragged between Admin and Member
    await seedRoles([
      ['Owner', 0, true],
      ['Admin', 1, true],
      ['Reviewer', 2],
      ['Member', 3, true],
    ])

    const { status } = await deleteRole('Reviewer')

    expect(status).toBe(200)
    expect(await positions()).toEqual([
      ['Owner', 0],
      ['Admin', 1],
      ['Member', 2],
    ])
  })

  it('keeps the relative order of the remaining roles', async () => {
    await seedRoles([
      ['Owner', 0, true],
      ['Reviewer', 1],
      ['Admin', 2, true],
      ['Auditor', 3],
      ['Member', 4, true],
    ])

    await deleteRole('Reviewer')

    expect(await positions()).toEqual([
      ['Owner', 0],
      ['Admin', 1],
      ['Auditor', 2],
      ['Member', 3],
    ])
  })

  it('drag-reorder still works after a delete', async () => {
    await seedRoles([
      ['Owner', 0, true],
      ['Admin', 1, true],
      ['Reviewer', 2],
      ['Auditor', 3],
      ['Member', 4, true],
    ])
    await deleteRole('Reviewer')

    const { status, body } = await reorderRoles(['Owner', 'Admin', 'Member', 'Auditor'])

    expect(status).toBe(200)
    expect(
      body.map((role: { name: string; position: number }) => [role.name, role.position]),
    ).toEqual([
      ['Owner', 0],
      ['Admin', 1],
      ['Member', 2],
      ['Auditor', 3],
    ])
    expect(await positions()).toEqual([
      ['Owner', 0],
      ['Admin', 1],
      ['Member', 2],
      ['Auditor', 3],
    ])
  })

  it('leaves positions alone when the delete is refused', async () => {
    await seedRoles([
      ['Owner', 0, true],
      ['Admin', 1, true],
      ['Reviewer', 2],
      ['Member', 3, true],
    ])
    await db.projectMember.create({
      data: { userId: USER_ID, projectId: PROJECT_ID, roleId: roleId('Reviewer') },
    })

    const { status } = await deleteRole('Reviewer')

    expect(status).toBe(400)
    expect(await positions()).toEqual([
      ['Owner', 0],
      ['Admin', 1],
      ['Reviewer', 2],
      ['Member', 3],
    ])
  })
})
