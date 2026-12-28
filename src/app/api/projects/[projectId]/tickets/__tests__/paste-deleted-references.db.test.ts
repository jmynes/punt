/**
 * Pasting a copy of a ticket whose label, sprint or parent has been deleted
 * (real test database, real permission checks, only the session is mocked).
 *
 * Paste copies what the board shows and sends it to the batch create. A label,
 * sprint or parent of the original can be gone by then: deleted in another tab
 * or by someone else, before this tab heard of it.
 *
 * What the batch create does with such a copy, pinned here as it is:
 *   - gone before the request is checked: the whole paste is refused with the
 *     rule's message and the position of the ticket, and nothing is created;
 *   - gone between the check and the insert: the same, refused by the
 *     database (400 naming what is gone), not a server error.
 *
 * Unlike people who left the project (`dropFormerMembers`), nothing is left
 * off the copy to let the rest through: paste has to be repeated once the
 * board has caught up.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { type FixtureUser, jsonRequest, memberProject } from '@/__tests__/utils/member-project'
import { db } from '@/lib/db'

const { session, race } = vi.hoisted(() => ({
  session: { user: null as { id: string } | null },
  /** Runs once, right after the named check of the request has passed */
  race: { after: null as string | null, step: null as (() => Promise<unknown>) | null, ran: 0 },
}))

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))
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
    validateLabelsInProject: thenRace('validateLabelsInProject', original.validateLabelsInProject),
    validateParentForCreate: thenRace('validateParentForCreate', original.validateParentForCreate),
    validateSprintNotCompletedUnresolved: thenRace(
      'validateSprintNotCompletedUnresolved',
      original.validateSprintNotCompletedUnresolved,
    ),
  }
})

import { POST as BATCH } from '../batch/route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const fixture = memberProject('paste-gone', 'PSTGN')
const { mallory, projectId, key: KEY, todoColumnId } = fixture
const LABEL = 'paste-gone-label'
const SPRINT = 'paste-gone-sprint'
const GONE = 'paste-gone-deleted'

/** What paste sends: the copies, and the flag that drops people who left. */
async function paste(tickets: Array<Record<string, unknown>>) {
  session.user = mallory as FixtureUser
  const response = await BATCH(
    jsonRequest({
      dropFormerMembers: true,
      tickets: tickets.map((ticket) => ({ columnId: todoColumnId, ...ticket })),
    }),
    { params: Promise.resolve({ projectId: KEY }) },
  )
  return { status: response.status, body: await response.json() }
}

function deleteAfter(after: string, row: () => Promise<unknown>) {
  race.after = after
  race.step = row
  race.ran = 0
}

let parentId: string
const copies = () => db.ticket.count({ where: { projectId, title: { startsWith: 'Copy' } } })

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await fixture.seed()
  await db.label.create({ data: { id: LABEL, name: 'bug', color: '#ff0000', projectId } })
  await db.sprint.create({
    data: { id: SPRINT, name: 'Sprint 1', number: 1, projectId, status: 'active' },
  })
  parentId = await fixture.ticket('parent', 1, mallory)
  race.after = null
  race.step = null
})

afterAll(async () => {
  await fixture.cleanup()
})

describe('pasting a copy that names something deleted before the request', () => {
  it.each([
    ['label', { labelIds: [LABEL, GONE] }, 'Label not found or does not belong to project'],
    ['sprint', { sprintId: GONE }, 'Sprint not found or does not belong to project'],
    ['parent', { parentId: GONE }, 'Parent ticket not found or does not belong to project'],
  ])(
    'a deleted %s: the paste is refused with the rule and the position, nothing is created',
    async (_name, fields, error) => {
      const pasted = await paste([
        { title: 'Copy one', labelIds: [LABEL], sprintId: SPRINT, parentId },
        { title: 'Copy two', ...fields },
      ])

      expect(pasted).toEqual({ status: 400, body: { error, index: 1 } })
      expect(await copies()).toBe(0)
    },
  )

  it('pastes a copy whose label, sprint and parent are all still there', async () => {
    const pasted = await paste([{ title: 'Copy', labelIds: [LABEL], sprintId: SPRINT, parentId }])

    expect(pasted.status).toBe(201)
    expect(pasted.body.tickets[0]).toMatchObject({ sprintId: SPRINT, parentId })
    expect(await copies()).toBe(1)
  })
})

describe('pasting a copy that names something deleted while the request is checked', () => {
  it('a label: 400, nothing created', async () => {
    deleteAfter('validateLabelsInProject', () => db.label.delete({ where: { id: LABEL } }))

    const pasted = await paste([{ title: 'Copy one' }, { title: 'Copy two', labelIds: [LABEL] }])

    expect(race.ran).toBe(1)
    expect(pasted).toEqual({
      status: 400,
      body: { error: 'One of the selected items no longer exists' },
    })
    expect(await copies()).toBe(0)
  })

  it('a sprint: 400 naming the sprint, nothing created', async () => {
    deleteAfter('validateSprintNotCompletedUnresolved', () =>
      db.sprint.delete({ where: { id: SPRINT } }),
    )

    const pasted = await paste([{ title: 'Copy one' }, { title: 'Copy two', sprintId: SPRINT }])

    expect(race.ran).toBe(1)
    expect(pasted).toEqual({
      status: 400,
      body: { error: 'The selected sprint no longer exists' },
    })
    expect(await copies()).toBe(0)
  })

  it('a parent: 400 naming the parent ticket, nothing created', async () => {
    deleteAfter('validateParentForCreate', () => db.ticket.delete({ where: { id: parentId } }))

    const pasted = await paste([{ title: 'Copy one' }, { title: 'Copy two', parentId }])

    expect(race.ran).toBe(1)
    expect(pasted).toEqual({
      status: 400,
      body: { error: 'The selected parent ticket no longer exists' },
    })
    expect(await copies()).toBe(0)
  })
})
