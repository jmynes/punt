/**
 * Moving a ticket to another project (real test database, real permission
 * checks, only the session is mocked).
 *
 * Moving a ticket out of a project takes it away from that project, like
 * deleting it there, and adds a ticket to the target, like creating one. So it
 * needs what those two need: `tickets.manage_any` in the source (or
 * `tickets.manage_own` for a ticket the user created) and `tickets.create` in
 * the target. Membership of both projects is not enough.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import type { Permission } from '@/lib/permissions'

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))

const session = vi.hoisted(() => ({ userId: null as string | null }))

vi.mock('@/lib/auth-helpers', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/auth-helpers')>()
  return {
    ...original,
    requireAuth: vi.fn(async () => {
      if (!session.userId) throw new Error('Unauthorized')
      const user = await db.user.findUniqueOrThrow({ where: { id: session.userId } })
      return {
        id: user.id,
        username: user.username,
        name: user.name,
        email: null,
        avatar: null,
        isSystemAdmin: user.isSystemAdmin,
        isActive: true,
      }
    }),
  }
})

import { POST } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const SOURCE = { id: 'mvperm-src', key: 'MVPSRC', column: 'mvperm-src-col' }
const TARGET = { id: 'mvperm-dst', key: 'MVPDST', column: 'mvperm-dst-col' }

const AUTHOR = 'mvperm-author'
const MOVER = 'mvperm-mover'
const ADMIN = 'mvperm-admin'
const USERS = [AUTHOR, MOVER, ADMIN]

const TICKET = 'mvperm-ticket'

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: [SOURCE.id, TARGET.id] } } })
  await db.user.deleteMany({ where: { id: { in: USERS } } })
}

/** Make a user a member of a project with exactly these permissions. */
async function grant(userId: string, project: typeof SOURCE, permissions: Permission[]) {
  const role = await db.role.create({
    data: { name: `role of ${userId}`, projectId: project.id, position: 5, permissions },
  })
  await db.projectMember.create({ data: { userId, projectId: project.id, roleId: role.id } })
}

async function seed() {
  await cleanup()
  await db.user.createMany({
    data: USERS.map((id) => ({
      id,
      username: id,
      name: id,
      passwordHash: 'x',
      isSystemAdmin: id === ADMIN,
    })),
  })
  for (const p of [SOURCE, TARGET]) {
    await db.project.create({ data: { id: p.id, name: p.key, key: p.key, nextTicketNumber: 10 } })
    await db.column.create({ data: { id: p.column, name: 'To Do', order: 0, projectId: p.id } })
  }
  // The ticket to move: created by AUTHOR, in the source project
  await db.ticket.create({
    data: {
      id: TICKET,
      number: 1,
      title: 'Ticket to move',
      order: 0,
      projectId: SOURCE.id,
      columnId: SOURCE.column,
      creatorId: AUTHOR,
    },
  })
}

async function move(userId: string, ticketId = TICKET) {
  session.userId = userId
  const response = await POST(
    new Request('http://localhost/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetProjectId: TARGET.key }),
    }),
    { params: Promise.resolve({ projectId: SOURCE.key, ticketId }) },
  )
  return { status: response.status, body: await response.json() }
}

const projectOf = async (ticketId: string) =>
  (await db.ticket.findUniqueOrThrow({ where: { id: ticketId } })).projectId

beforeEach(async () => {
  await seed()
})

afterEach(() => {
  session.userId = null
})

afterAll(async () => {
  await cleanup()
})

describe('POST /api/projects/[projectId]/tickets/[ticketId]/move', () => {
  it('refuses a member of both projects who may not manage the ticket', async () => {
    // What the default Viewer role is, plus the right to create in the target
    await grant(MOVER, SOURCE, [])
    await grant(MOVER, TARGET, ['tickets.create'])

    const { status, body } = await move(MOVER)

    expect(status).toBe(403)
    expect(body.error).toMatch(/^Forbidden/)
    expect(await projectOf(TICKET)).toBe(SOURCE.id)
  })

  it('refuses a member who may only manage their own tickets, for somebody else’s ticket', async () => {
    await grant(MOVER, SOURCE, ['tickets.create', 'tickets.manage_own'])
    await grant(MOVER, TARGET, ['tickets.create'])

    const { status } = await move(MOVER)

    expect(status).toBe(403)
    expect(await projectOf(TICKET)).toBe(SOURCE.id)
  })

  it('refuses a member who may not create tickets in the target project', async () => {
    await grant(MOVER, SOURCE, ['tickets.manage_any'])
    await grant(MOVER, TARGET, ['tickets.manage_any'])

    const { status, body } = await move(MOVER)

    expect(status).toBe(403)
    expect(body.error).toBe('Forbidden: Missing permission tickets.create')
    expect(await projectOf(TICKET)).toBe(SOURCE.id)
    // Nothing was consumed in either project
    const source = await db.project.findUniqueOrThrow({ where: { id: SOURCE.id } })
    const target = await db.project.findUniqueOrThrow({ where: { id: TARGET.id } })
    expect([source.nextTicketNumber, target.nextTicketNumber]).toEqual([10, 10])
  })

  it('moves the ticket for a member who may manage any ticket and create in the target', async () => {
    await grant(MOVER, SOURCE, ['tickets.manage_any'])
    await grant(MOVER, TARGET, ['tickets.create'])

    const { status, body } = await move(MOVER)

    expect(status).toBe(200)
    expect(body.ticket).toMatchObject({ id: TICKET, projectId: TARGET.id, number: 10 })
    expect(await projectOf(TICKET)).toBe(TARGET.id)
  })

  it('moves a ticket for its creator with tickets.manage_own', async () => {
    await grant(AUTHOR, SOURCE, ['tickets.create', 'tickets.manage_own'])
    await grant(AUTHOR, TARGET, ['tickets.create'])

    const { status } = await move(AUTHOR)

    expect(status).toBe(200)
    expect(await projectOf(TICKET)).toBe(TARGET.id)
  })

  it('moves the ticket for a system admin who is a member of neither project', async () => {
    const { status } = await move(ADMIN)

    expect(status).toBe(200)
    expect(await projectOf(TICKET)).toBe(TARGET.id)
  })

  describe('a ticket with subtasks', () => {
    const PARENT_OF_TICKET = 'mvperm-grandparent'
    const CHILD_1 = 'mvperm-child-1'
    const CHILD_2 = 'mvperm-child-2'

    beforeEach(async () => {
      await db.ticket.create({
        data: {
          id: PARENT_OF_TICKET,
          number: 2,
          title: 'Epic',
          order: 1,
          projectId: SOURCE.id,
          columnId: SOURCE.column,
        },
      })
      await db.ticket.update({ where: { id: TICKET }, data: { parentId: PARENT_OF_TICKET } })
      await db.ticket.createMany({
        data: [CHILD_1, CHILD_2].map((id, index) => ({
          id,
          number: 3 + index,
          title: `Subtask ${index + 1}`,
          order: 2 + index,
          projectId: SOURCE.id,
          columnId: SOURCE.column,
          parentId: TICKET,
        })),
      })
      await grant(MOVER, SOURCE, ['tickets.manage_any'])
      await grant(MOVER, TARGET, ['tickets.create'])
    })

    it('leaves the subtasks in their project, detached: no ticket has a parent in another project', async () => {
      const events: Array<{ type: string; projectId: string; ticketId: string }> = []
      const unsubscribe = projectEvents.subscribeToProject(SOURCE.id, (event) => {
        if ('ticketId' in event) events.push(event)
      })

      const { status } = await move(MOVER)
      unsubscribe()

      expect(status).toBe(200)
      const tickets = await db.ticket.findMany({
        where: { id: { in: [TICKET, CHILD_1, CHILD_2] } },
        select: { id: true, projectId: true, parentId: true },
        orderBy: { id: 'asc' },
      })
      expect(tickets).toEqual([
        { id: CHILD_1, projectId: SOURCE.id, parentId: null },
        { id: CHILD_2, projectId: SOURCE.id, parentId: null },
        // The moved ticket loses its own parent too (as the dialog says)
        { id: TICKET, projectId: TARGET.id, parentId: null },
      ])
      const withParent = await db.ticket.findMany({
        where: { projectId: { in: [SOURCE.id, TARGET.id] }, parentId: { not: null } },
        select: { id: true, projectId: true, parent: { select: { projectId: true } } },
      })
      expect(withParent.filter((t) => t.parent?.projectId !== t.projectId)).toEqual([])

      // Open boards of the source project refresh the detached subtasks
      expect(events.filter((e) => e.type === 'ticket.updated').map((e) => e.ticketId)).toEqual([
        CHILD_1,
        CHILD_2,
      ])
    })
  })
})
