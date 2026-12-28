/**
 * A ticket update that names a user, sprint or parent which is deleted while
 * the request is on its way (real test database, the real PATCH handler).
 *
 * The handler checks what the request names against the project and then
 * writes. Between the two, another request can delete the row that was just
 * checked: the database then refuses the write on its foreign key (Prisma
 * P2003). That is not a server fault: the answer is 400 and says what no
 * longer exists, and nothing of the request is written.
 *
 * The race is forced: the row is deleted right after the handler's own check
 * of it has passed.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { type FixtureUser, jsonRequest, memberProject } from '@/__tests__/utils/member-project'
import { db } from '@/lib/db'

const { session, race } = vi.hoisted(() => ({
  session: { user: null as { id: string } | null },
  /** Runs once, right after the named check of the handler has passed */
  race: { after: null as string | null, step: null as (() => Promise<unknown>) | null, ran: 0 },
}))

vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => null) }))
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
vi.mock('@/lib/ticket-mutations-server', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/ticket-mutations-server')>()
  // biome-ignore lint/suspicious/noExplicitAny: wraps the checks generically
  const thenRace = <T extends (...args: any[]) => Promise<unknown>>(name: string, check: T): T =>
    (async (...args: Parameters<T>) => {
      const result = await check(...args)
      if (race.after === name && race.step) {
        const run = race.step
        race.step = null
        race.ran++
        await run()
      }
      return result
    }) as T
  return {
    ...original,
    validateProjectMembership: thenRace(
      'validateProjectMembership',
      original.validateProjectMembership,
    ),
    validateMemberships: thenRace('validateMemberships', original.validateMemberships),
    validateSprintNotCompletedUnresolved: thenRace(
      'validateSprintNotCompletedUnresolved',
      original.validateSprintNotCompletedUnresolved,
    ),
    validateParentForUpdate: thenRace('validateParentForUpdate', original.validateParentForUpdate),
  }
})

import { PATCH } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const fixture = memberProject('refrace', 'REFRACE')
const { bob, mallory, projectId, key: KEY } = fixture
const SPRINT = 'refrace-sprint'

let ticketId: string

async function patch(body: unknown) {
  session.user = bob
  const response = await PATCH(jsonRequest(body, 'PATCH'), {
    params: Promise.resolve({ projectId: KEY, ticketId }),
  })
  return { status: response.status, body: await response.json() }
}

/** Delete `row` once the handler's check `after` has passed. */
function deleteAfter(after: string, row: () => Promise<unknown>) {
  race.after = after
  race.step = row
  race.ran = 0
}

const deleteUser = (user: FixtureUser) => () => db.user.delete({ where: { id: user.id } })

const stored = () =>
  db.ticket.findUniqueOrThrow({
    where: { id: ticketId },
    include: { watchers: true, sprintHistory: true },
  })

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await fixture.seed()
  ticketId = await fixture.ticket('one', 1, bob)
  await db.sprint.create({
    data: { id: SPRINT, name: 'Sprint 1', number: 1, projectId, status: 'active' },
  })
  race.after = null
  race.step = null
})

afterAll(async () => {
  await fixture.cleanup()
})

describe('PATCH tickets/[ticketId] naming a row that is deleted before the write', () => {
  it('an assignee whose account is deleted: 400 naming the assignee, nothing written', async () => {
    deleteAfter('validateProjectMembership', deleteUser(mallory))

    const answer = await patch({ assigneeId: mallory.id, title: 'Renamed too' })

    expect(race.ran).toBe(1)
    expect(answer).toEqual({
      status: 400,
      body: { error: 'The selected assignee no longer exists' },
    })
    expect(await stored()).toMatchObject({ assigneeId: null, title: 'one' })
    expect(await db.ticketActivity.count({ where: { ticketId } })).toBe(0)
  })

  it('a reporter whose account is deleted: 400 naming the reporter', async () => {
    deleteAfter('validateProjectMembership', deleteUser(mallory))

    const answer = await patch({ reporterId: mallory.id })

    expect(race.ran).toBe(1)
    expect(answer).toEqual({
      status: 400,
      body: { error: 'The selected reporter no longer exists' },
    })
    expect(await stored()).toMatchObject({ creatorId: bob.id })
  })

  it('a watcher whose account is deleted: 400 naming the watcher, the list is kept', async () => {
    await db.ticketWatcher.create({ data: { ticketId, userId: bob.id } })
    deleteAfter('validateMemberships', deleteUser(mallory))

    const answer = await patch({ watcherIds: [mallory.id] })

    expect(race.ran).toBe(1)
    expect(answer).toEqual({
      status: 400,
      body: { error: 'The selected watcher no longer exists' },
    })
    expect((await stored()).watchers.map((watcher) => watcher.userId)).toEqual([bob.id])
  })

  it('a sprint that is deleted: 400 naming the sprint, no sprint history', async () => {
    deleteAfter('validateSprintNotCompletedUnresolved', () =>
      db.sprint.delete({ where: { id: SPRINT } }),
    )

    const answer = await patch({ sprintId: SPRINT })

    expect(race.ran).toBe(1)
    expect(answer).toEqual({
      status: 400,
      body: { error: 'The selected sprint no longer exists' },
    })
    expect(await stored()).toMatchObject({ sprintId: null, sprintHistory: [] })
  })

  it('a parent that is deleted: 400 naming the parent ticket', async () => {
    const parentId = await fixture.ticket('parent', 2, bob)
    deleteAfter('validateParentForUpdate', () => db.ticket.delete({ where: { id: parentId } }))

    const answer = await patch({ parentId })

    expect(race.ran).toBe(1)
    expect(answer).toEqual({
      status: 400,
      body: { error: 'The selected parent ticket no longer exists' },
    })
    expect(await stored()).toMatchObject({ parentId: null })
  })
})
