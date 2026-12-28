/**
 * Integration tests for the dashboard ticket counts (real test database, auth
 * mocked): a user only gets counts from projects they can see.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const MEMBER_ID = 'dash-stats-member'
const OUTSIDER_ID = 'dash-stats-outsider'
const ADMIN_ID = 'dash-stats-admin'
const MINE = 'dash-stats-project-mine'
const OTHER = 'dash-stats-project-other'

const auth = vi.hoisted(() => ({
  user: null as { id: string; isSystemAdmin: boolean } | null,
}))

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn(async () => {
    if (!auth.user) throw new Error('Unauthorized')
    return auth.user
  }),
}))

import { GET } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

async function stats(user: { id: string; isSystemAdmin: boolean } | null) {
  auth.user = user
  const response = await GET()
  return { status: response.status, body: await response.json() }
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: [MINE, OTHER] } } })
  await db.user.deleteMany({ where: { id: { in: [MEMBER_ID, OUTSIDER_ID, ADMIN_ID] } } })
}

/** A project with To Do / In Progress / Done columns holding the given ticket counts. */
async function seedProject(
  id: string,
  key: string,
  counts: { todo: number; progress: number; done: number },
) {
  await db.project.create({ data: { id, name: `Dashboard stats ${key}`, key } })
  const columns = [
    { id: `${id}-todo`, name: 'To Do', count: counts.todo },
    { id: `${id}-progress`, name: 'In Progress', count: counts.progress },
    { id: `${id}-done`, name: 'Done', count: counts.done },
  ]
  await db.column.createMany({
    data: columns.map((column, order) => ({
      id: column.id,
      name: column.name,
      order,
      projectId: id,
    })),
  })
  let number = 0
  await db.ticket.createMany({
    data: columns.flatMap((column) =>
      Array.from({ length: column.count }, (_, order) => {
        number += 1
        return { title: `Ticket ${number}`, number, order, projectId: id, columnId: column.id }
      }),
    ),
  })
}

describe('GET /api/dashboard/stats', () => {
  beforeEach(async () => {
    await cleanup()
    await db.user.createMany({
      data: [
        { id: MEMBER_ID, username: 'dash-stats-member', name: 'Member', passwordHash: 'x' },
        { id: OUTSIDER_ID, username: 'dash-stats-outsider', name: 'Outsider', passwordHash: 'x' },
        {
          id: ADMIN_ID,
          username: 'dash-stats-admin',
          name: 'Admin',
          passwordHash: 'x',
          isSystemAdmin: true,
        },
      ],
    })
    await seedProject(MINE, 'DSTM', { todo: 2, progress: 1, done: 3 })
    await seedProject(OTHER, 'DSTO', { todo: 4, progress: 5, done: 6 })
    await db.role.create({ data: { id: `${MINE}-member`, name: 'Member', projectId: MINE } })
    await db.projectMember.create({
      data: { userId: MEMBER_ID, projectId: MINE, roleId: `${MINE}-member` },
    })
  })

  afterEach(cleanup)

  it('returns zeros to a user who is not a member of any project', async () => {
    const { status, body } = await stats({ id: OUTSIDER_ID, isSystemAdmin: false })

    expect(status).toBe(200)
    expect(body).toEqual({ openTickets: 0, inProgress: 0, completed: 0 })
  })

  it('counts only the tickets of the projects the user is a member of', async () => {
    const { status, body } = await stats({ id: MEMBER_ID, isSystemAdmin: false })

    expect(status).toBe(200)
    expect(body).toEqual({ openTickets: 2, inProgress: 1, completed: 3 })
  })

  it('counts every project for a system admin, like the project list does', async () => {
    const { status, body } = await stats({ id: ADMIN_ID, isSystemAdmin: true })

    expect(status).toBe(200)
    // Other suites may leave their own rows behind, so only a lower bound is exact
    expect(body.openTickets).toBeGreaterThanOrEqual(6)
    expect(body.inProgress).toBeGreaterThanOrEqual(6)
    expect(body.completed).toBeGreaterThanOrEqual(9)
  })

  it('rejects a signed-out request', async () => {
    const { status } = await stats(null)

    expect(status).toBe(401)
  })
})
