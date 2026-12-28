/**
 * Moving a ticket to another project is one transaction (real test database,
 * only the session is mocked).
 *
 * The move writes to two projects: the source retires the ticket's number
 * (its counter must be past it, so the number is never handed out again) and
 * the target hands out a new one. Either all of it happens or none of it. The
 * source's counter used to be written before the transaction started, so a
 * move that failed still changed the project the ticket never left.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { ALL_PERMISSIONS } from '@/lib/permissions'

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))

const session = vi.hoisted(() => ({ userId: null as string | null }))

vi.mock('@/lib/auth-helpers', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/auth-helpers')>()
  return {
    ...original,
    requireAuth: vi.fn(async () => {
      if (!session.userId) throw new Error('Unauthorized')
      return {
        id: session.userId,
        username: session.userId,
        name: session.userId,
        email: null,
        avatar: null,
        isSystemAdmin: false,
        isActive: true,
      }
    }),
  }
})

/** Set by a test to pause a move right after it has written to its source project. */
const hooks = vi.hoisted(() => ({ afterRetire: null as (() => Promise<void>) | null }))

// The real allocation, wrapped so that one test can make the number it hands
// out collide with a ticket that is already in the target project, and the
// real retirement, followed by the pause above
vi.mock('@/lib/ticket-number', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/ticket-number')>()
  return {
    ...original,
    allocateTicketNumberAndOrder: vi.fn(original.allocateTicketNumberAndOrder),
    retireTicketNumber: async (...args: Parameters<typeof original.retireTicketNumber>) => {
      await original.retireTicketNumber(...args)
      await hooks.afterRetire?.()
    },
  }
})

import { allocateTicketNumberAndOrder } from '@/lib/ticket-number'
import { POST } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

// 'mvatom-a' sorts before 'mvatom-b': the tests move in both directions
const A = { id: 'mvatom-a', key: 'MVATOMA', column: 'mvatom-a-col' }
const B = { id: 'mvatom-b', key: 'MVATOMB', column: 'mvatom-b-col' }
const MOVER = 'mvatom-mover'

/** Ticket 5 of A, ticket 7 of B: each is its project's highest number. */
const IN_A = 'mvatom-ticket-a5'
const IN_B = 'mvatom-ticket-b7'

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: [A.id, B.id] } } })
  await db.user.deleteMany({ where: { id: MOVER } })
}

async function seed() {
  await cleanup()
  await db.user.create({ data: { id: MOVER, username: MOVER, name: MOVER, passwordHash: 'x' } })
  for (const p of [A, B]) {
    // A counter that has fallen behind the numbers in use, as after a restore
    // from an older backup: the one case in which a move writes to the source
    await db.project.create({ data: { id: p.id, name: p.key, key: p.key, nextTicketNumber: 2 } })
    await db.column.create({ data: { id: p.column, name: 'To Do', order: 0, projectId: p.id } })
    const role = await db.role.create({
      data: { name: 'Owner', projectId: p.id, position: 0, permissions: [...ALL_PERMISSIONS] },
    })
    await db.projectMember.create({ data: { userId: MOVER, projectId: p.id, roleId: role.id } })
  }
  await db.ticket.createMany({
    data: [
      { id: IN_A, number: 5, projectId: A.id, columnId: A.column },
      { id: IN_B, number: 7, projectId: B.id, columnId: B.column },
    ].map((t) => ({ ...t, title: t.id, order: 0, creatorId: MOVER })),
  })
}

async function move(ticketId: string, from: typeof A, to: typeof A) {
  session.userId = MOVER
  const response = await POST(
    new Request('http://localhost/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetProjectId: to.key }),
    }),
    { params: Promise.resolve({ projectId: from.key, ticketId }) },
  )
  return { status: response.status, body: await response.json() }
}

const counter = async (project: typeof A) =>
  (await db.project.findUniqueOrThrow({ where: { id: project.id } })).nextTicketNumber

const ticket = (id: string) =>
  db.ticket.findUniqueOrThrow({ where: { id }, select: { projectId: true, number: true } })

beforeEach(async () => {
  await seed()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  session.userId = null
  hooks.afterRetire = null
  vi.restoreAllMocks()
})

afterAll(async () => {
  await cleanup()
})

describe('POST /api/projects/[projectId]/tickets/[ticketId]/move: all or nothing', () => {
  it('retires the number in the source project when the move succeeds', async () => {
    const { status, body } = await move(IN_A, A, B)

    expect(status).toBe(200)
    expect(body.ticket).toMatchObject({ id: IN_A, projectId: B.id, number: 8 })
    // A-5 is never handed out again, although no ticket of A holds it any more
    expect(await counter(A)).toBe(6)
    expect(await counter(B)).toBe(9)
  })

  it('leaves both projects as they were when the ticket cannot be written', async () => {
    // The number handed out in the target is already taken there: the
    // database refuses the ticket update, the last write of the move
    vi.mocked(allocateTicketNumberAndOrder).mockImplementationOnce(async (tx, projectId) => {
      const real = await vi
        .importActual<typeof import('@/lib/ticket-number')>('@/lib/ticket-number')
        .then((original) => original.allocateTicketNumberAndOrder(tx, projectId))
      return { ...real, number: 7 }
    })

    const { status } = await move(IN_A, A, B)

    expect(status).toBe(500)
    expect(await ticket(IN_A)).toEqual({ projectId: A.id, number: 5 })
    // Nothing of the failed move stays behind, in either project
    expect(await counter(A)).toBe(2)
    expect(await counter(B)).toBe(2)
  })

  it('moves tickets in opposite directions at the same time without a deadlock', async () => {
    // Both moves write to both projects (each source counter is behind): they
    // must take the two project locks in the same order.
    //
    // Each move pauses once it has written to its source project, until the
    // other has done so too. If each took its source first and its target
    // second, both would get that far, and then wait for each other for ever
    // (PostgreSQL ends one of them: a 500). With the locks taken in one order
    // the second move is still waiting for its first lock, so the pause of the
    // first simply runs out.
    let written = 0
    let bothWritten = () => {}
    const meeting = new Promise<void>((resolve) => {
      bothWritten = resolve
    })
    hooks.afterRetire = async () => {
      written += 1
      if (written === 2) bothWritten()
      await Promise.race([meeting, new Promise((resolve) => setTimeout(resolve, 500))])
    }

    const results = await Promise.all([move(IN_A, A, B), move(IN_B, B, A)])

    expect(results.map((result) => result.status)).toEqual([200, 200])
    expect((await ticket(IN_A)).projectId).toBe(B.id)
    expect((await ticket(IN_B)).projectId).toBe(A.id)
    // Each project's counter is past the number that left it and the one it gave out
    const [a, b] = [await ticket(IN_B), await ticket(IN_A)]
    expect(await counter(A)).toBeGreaterThan(Math.max(5, a.number))
    expect(await counter(B)).toBeGreaterThan(Math.max(7, b.number))
  })
})
