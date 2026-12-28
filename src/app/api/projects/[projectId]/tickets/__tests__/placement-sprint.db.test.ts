/**
 * The placement request with a sprint: PATCH /api/projects/[projectId]/tickets
 * (PUNT-468 #4). Real test database and real permission checks; only the
 * session is mocked.
 *
 * What the web client does with it (a row sent to another section of the
 * sprint/backlog table, its undo and its redo) is tested against the board
 * store in src/lib/actions/__tests__/table-drop-parity.db.test.ts.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { type FixtureUser, jsonRequest, memberProject } from '@/__tests__/utils/member-project'
import { db } from '@/lib/db'

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))

const session = vi.hoisted(() => ({ user: null as FixtureUser | null }))

vi.mock('@/lib/auth-helpers', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/auth-helpers')>()
  return {
    ...original,
    requireAuth: vi.fn(async () => {
      if (!session.user) throw new Error('Unauthorized')
      return { ...session.user, email: null, avatar: null, isActive: true }
    }),
  }
})

import { PATCH } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const fixture = memberProject('place-sprint', 'PLSPR')
const { alice, bob, mallory, key: KEY, projectId, doneColumnId } = fixture
const SPRINT = 'place-sprint-sprint-1'
const CLOSED = 'place-sprint-sprint-closed'
const ELSEWHERE = 'place-sprint-sprint-elsewhere'

let hers1: string
let hers2: string
let alices: string

async function place(body: unknown) {
  const response = await PATCH(jsonRequest(body, 'PATCH'), {
    params: Promise.resolve({ projectId: KEY }),
  })
  return { status: response.status, body: await response.json() }
}

/** Every ticket of the project: its sprint and its rank. */
const state = async () =>
  Object.fromEntries(
    (
      await db.ticket.findMany({
        where: { projectId },
        orderBy: { order: 'asc' },
        select: { title: true, sprintId: true, order: true, columnId: true },
      })
    ).map((ticket) => [ticket.title, [ticket.sprintId, ticket.order, ticket.columnId]]),
  )
const historyOf = (ticketId: string) =>
  db.ticketActivity.findMany({
    where: { ticketId },
    orderBy: { createdAt: 'asc' },
    select: { field: true, oldValue: true, newValue: true, userId: true },
  })
const sprintHistoryOf = (ticketId: string) =>
  db.ticketSprintHistory.findMany({
    where: { ticketId },
    select: { sprintId: true, entryType: true, exitStatus: true },
  })

beforeEach(async () => {
  await fixture.seed()
  await db.project.deleteMany({ where: { id: 'place-sprint-other' } })
  await db.project.create({
    data: { id: 'place-sprint-other', name: 'Other', key: 'PLSPO' },
  })
  await db.sprint.createMany({
    data: [
      { id: SPRINT, name: 'Sprint 1', number: 1, status: 'active', projectId },
      { id: CLOSED, name: 'Sprint 0', number: 2, status: 'completed', projectId },
      {
        id: ELSEWHERE,
        name: 'Theirs',
        number: 1,
        status: 'active',
        projectId: 'place-sprint-other',
      },
    ],
  })
  // Ranked 0, 1, 2, as every placement leaves a project
  hers1 = await fixture.ticket('hers1', 1, mallory, { order: 0 })
  hers2 = await fixture.ticket('hers2', 2, mallory, { order: 1 })
  alices = await fixture.ticket('alices', 3, alice, { order: 2 })
  session.user = alice
})

afterAll(async () => {
  await db.project.deleteMany({ where: { id: 'place-sprint-other' } })
  await fixture.cleanup()
})

describe('PATCH /tickets with a sprint', () => {
  it('sends the tickets to the sprint and ranks them, in one request', async () => {
    const { status, body } = await place({
      placements: [{ ticketIds: [alices, hers1], sprintId: SPRINT, beforeTicketId: hers2 }],
    })

    expect(status, JSON.stringify(body)).toBe(200)
    expect(await state()).toMatchObject({
      alices: [SPRINT, 0, expect.any(String)],
      hers1: [SPRINT, 1, expect.any(String)],
      hers2: [null, 2, expect.any(String)],
    })
    expect(body.tickets.map((t: { sprintId: string }) => t.sprintId)).toEqual([SPRINT, SPRINT])
  })

  it('writes the activity entry and the sprint history, and answers with a token per ticket', async () => {
    const { body } = await place({ ticketIds: [hers1, hers2], sprintId: SPRINT })

    for (const ticketId of [hers1, hers2]) {
      expect(await historyOf(ticketId)).toEqual([
        { field: 'sprint', oldValue: null, newValue: 'Sprint 1', userId: alice.id },
      ])
      expect(await sprintHistoryOf(ticketId)).toEqual([
        { sprintId: SPRINT, entryType: 'added', exitStatus: null },
      ])
    }
    expect(body._activity.undoTokens.map((t: { ticketId: string }) => t.ticketId)).toEqual([
      hers1,
      hers2,
    ])
    for (const { undoToken } of body._activity.undoTokens) {
      expect(undoToken).toEqual(expect.any(String))
    }
  })

  it('a sprint without a position changes the sprint and leaves every rank', async () => {
    const before = await state()

    const { status } = await place({ ticketIds: [hers2], sprintId: SPRINT })

    expect(status).toBe(200)
    expect(await state()).toEqual({ ...before, hers2: [SPRINT, before.hers2[1], before.hers2[2]] })
  })

  it('back to the backlog: the sprint history says the ticket was removed', async () => {
    await place({ ticketIds: [hers1], sprintId: SPRINT })

    await place({ ticketIds: [hers1], sprintId: null })

    expect((await state()).hers1[0]).toBeNull()
    expect(await sprintHistoryOf(hers1)).toEqual([
      { sprintId: SPRINT, entryType: 'added', exitStatus: 'removed' },
    ])
    expect((await historyOf(hers1)).map((entry) => [entry.oldValue, entry.newValue])).toEqual([
      [null, 'Sprint 1'],
      ['Sprint 1', null],
    ])
  })

  it('writes nothing for a ticket that is in the sprint already', async () => {
    await place({ ticketIds: [hers1], sprintId: SPRINT })

    const { body } = await place({ ticketIds: [hers1, hers2], sprintId: SPRINT })

    expect(await historyOf(hers1)).toHaveLength(1)
    expect(body._activity.undoTokens.map((t: { ticketId: string }) => t.ticketId)).toEqual([hers2])
  })

  it('refuses a sprint of another project, and one that does not exist: nothing changes', async () => {
    const before = await state()

    const theirs = await place({ ticketIds: [hers1], sprintId: ELSEWHERE, afterTicketId: alices })
    const none = await place({ ticketIds: [hers1], sprintId: 'no-such-sprint' })

    expect([theirs.status, none.status]).toEqual([400, 400])
    expect(theirs.body.error).toBe('Sprint not found or does not belong to project')
    expect(await state()).toEqual(before)
  })

  it('refuses an unresolved ticket for a completed sprint, as the ticket PATCH does', async () => {
    const before = await state()

    const { status, body } = await place({ ticketIds: [hers1, hers2], sprintId: CLOSED })

    expect(status).toBe(400)
    expect(body.error).toMatch(/completed sprint/)
    expect(await state()).toEqual(before)
    expect(await historyOf(hers1)).toEqual([])
  })

  it('a ticket that the same request moves to Done may join a completed sprint', async () => {
    const { status } = await place({
      ticketIds: [hers1],
      toColumnId: doneColumnId,
      sprintId: CLOSED,
    })

    expect(status).toBe(200)
    expect((await state()).hers1).toEqual([CLOSED, expect.any(Number), doneColumnId])
    expect((await historyOf(hers1)).map((entry) => entry.field).sort()).toEqual([
      'resolution',
      'sprint',
      'status',
    ])
  })

  it('a placement that cannot be made leaves the sprints of the whole request alone', async () => {
    const before = await state()

    // The first placement is fine; the second names a neighbour that is not there
    const { status } = await place({
      placements: [
        { ticketIds: [hers1], sprintId: SPRINT },
        { ticketIds: [hers2], sprintId: SPRINT, afterTicketId: 'no-such-ticket' },
      ],
    })

    expect(status).toBe(400)
    expect(await state()).toEqual(before)
    expect(await sprintHistoryOf(hers1)).toEqual([])
    expect(await historyOf(hers1)).toEqual([])
  })
})

describe('who may send tickets to a sprint with it', () => {
  it('a member may move her own tickets, as with the PATCH of each ticket', async () => {
    session.user = mallory

    const { status } = await place({
      placements: [{ ticketIds: [hers1, hers2], sprintId: SPRINT, beforeTicketId: alices }],
    })

    expect(status).toBe(200)
    expect(await state()).toMatchObject({
      hers1: [SPRINT, 0, expect.any(String)],
      hers2: [SPRINT, 1, expect.any(String)],
    })
    expect((await historyOf(hers1))[0].userId).toBe(mallory.id)
  })

  it("not somebody else's ticket, alone or among her own: nothing changes", async () => {
    session.user = mallory
    const before = await state()

    const alone = await place({ ticketIds: [alices], sprintId: SPRINT })
    const among = await place({ ticketIds: [hers1, alices], sprintId: SPRINT })
    const ranked = await place({ ticketIds: [alices], beforeTicketId: hers1 })

    expect([alone.status, among.status, ranked.status]).toEqual([403, 403, 403])
    expect(await state()).toEqual(before)
  })

  it('an admin may move any ticket', async () => {
    session.user = bob

    const { status } = await place({ ticketIds: [hers1, alices], sprintId: SPRINT })

    expect(status).toBe(200)
  })

  it('a ticket that does not exist is refused like one of another project', async () => {
    session.user = mallory

    const { status, body } = await place({ ticketIds: [hers1, 'no-such-ticket'], sprintId: SPRINT })

    expect(status).toBe(400)
    expect(body.error).toBe('One or more tickets not found or do not belong to project')
    expect((await state()).hers1[0]).toBeNull()
  })
})
