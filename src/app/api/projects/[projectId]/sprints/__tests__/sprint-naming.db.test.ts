/**
 * Integration tests for sprint naming and numbering through the API routes
 * (real test database, auth mocked).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const PROJECT_ID = 'sprint-naming-test-project'
const PROJECT_KEY = 'SNAME'
const USER_ID = 'sprint-naming-test-user'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'sprint-naming-test-user', name: 'Tester' }),
  requireProjectByKey: vi.fn().mockResolvedValue('sprint-naming-test-project'),
  requirePermission: vi.fn().mockResolvedValue(undefined),
  requireMembership: vi.fn().mockResolvedValue(undefined),
}))

import { POST as COMPLETE } from '../[sprintId]/complete/route'
import { PATCH } from '../[sprintId]/route'
import { POST as START } from '../[sprintId]/start/route'
import { GET as NEXT_NUMBER } from '../next-number/route'
import { POST as CREATE } from '../route'

const DAY = 86_400_000

function jsonRequest(method: string, body: unknown) {
  return new Request('http://localhost/api', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function createSprint(body: Record<string, unknown>) {
  const response = await CREATE(jsonRequest('POST', body), {
    params: Promise.resolve({ projectId: PROJECT_KEY }),
  })
  return { status: response.status, body: await response.json() }
}

async function patchSprint(sprintId: string, body: Record<string, unknown>) {
  const response = await PATCH(jsonRequest('PATCH', body), {
    params: Promise.resolve({ projectId: PROJECT_KEY, sprintId }),
  })
  return { status: response.status, body: await response.json() }
}

async function completeSprint(sprintId: string, body: Record<string, unknown>) {
  const response = await COMPLETE(jsonRequest('POST', body), {
    params: Promise.resolve({ projectId: PROJECT_KEY, sprintId }),
  })
  return { status: response.status, body: await response.json() }
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT_ID } })
  await db.user.deleteMany({ where: { id: USER_ID } })
}

describe('sprint naming through the API', () => {
  beforeEach(async () => {
    await cleanup()
    await db.user.create({
      data: { id: USER_ID, username: 'sprint-naming-tester', name: 'Tester', passwordHash: 'x' },
    })
    await db.project.create({ data: { id: PROJECT_ID, name: 'Naming', key: PROJECT_KEY } })
  })

  afterEach(cleanup)

  describe('POST /sprints', () => {
    it.each([
      ['an empty name', { name: '' }],
      ['a whitespace-only name', { name: '   ' }],
      ['no name at all', {}],
      ['a null name', { name: null }],
    ])('names the sprint "Sprint N" when given %s', async (_label, body) => {
      const { status, body: sprint } = await createSprint(body)

      expect(status).toBe(201)
      expect(sprint.name).toBe('Sprint 1')
      expect(sprint.number).toBe(1)
    })

    it('keeps a custom name and still gives the sprint the next number', async () => {
      await createSprint({})

      const { body: sprint } = await createSprint({ name: '  Jira Inspiration ' })

      expect(sprint.name).toBe('Jira Inspiration')
      expect(sprint.number).toBe(2)
    })

    it('counts custom-named sprints when numbering the next unnamed one', async () => {
      await createSprint({ name: 'Sprint 11' })
      await createSprint({ name: 'Jira Inspiration' })

      const { body: sprint } = await createSprint({})

      expect(sprint.name).toBe('Sprint 3')
    })

    it('rejects a name longer than 100 characters', async () => {
      const { status } = await createSprint({ name: 'x'.repeat(101) })

      expect(status).toBe(400)
      expect(await db.sprint.count({ where: { projectId: PROJECT_ID } })).toBe(0)
    })
  })

  describe('GET /sprints/next-number', () => {
    it('returns the number the next sprint will get', async () => {
      await createSprint({ name: 'Jira Inspiration' })

      const response = await NEXT_NUMBER(new Request('http://localhost/api'), {
        params: Promise.resolve({ projectId: PROJECT_KEY }),
      })

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ number: 2 })
      expect((await createSprint({})).body.name).toBe('Sprint 2')
    })
  })

  describe('PATCH /sprints/[sprintId]', () => {
    it('resets the name to "Sprint N" when the name is cleared', async () => {
      await createSprint({})
      const { body: created } = await createSprint({ name: 'Jira Inspiration' })

      const { status, body: sprint } = await patchSprint(created.id, { name: '  ' })

      expect(status).toBe(200)
      expect(sprint.name).toBe('Sprint 2')
      expect(sprint.number).toBe(2)
    })

    it('renames a sprint without changing its number', async () => {
      const { body: created } = await createSprint({})

      const { body: sprint } = await patchSprint(created.id, { name: 'Refinement' })

      expect(sprint.name).toBe('Refinement')
      expect(sprint.number).toBe(1)
    })

    it('leaves the name alone when the update does not mention it', async () => {
      const { body: created } = await createSprint({ name: 'Refinement' })

      const { body: sprint } = await patchSprint(created.id, { goal: 'Polish' })

      expect(sprint.name).toBe('Refinement')
      expect(sprint.goal).toBe('Polish')
    })

    it('numbers a legacy sprint when its name is cleared', async () => {
      const legacy = await db.sprint.create({ data: { name: 'Old', projectId: PROJECT_ID } })

      const { body: sprint } = await patchSprint(legacy.id, { name: '' })

      expect(sprint.number).toBe(1)
      expect(sprint.name).toBe('Sprint 1')
    })
  })

  describe('POST /sprints/[sprintId]/start', () => {
    async function startSprint(sprintId: string, body: Record<string, unknown> = {}) {
      const response = await START(jsonRequest('POST', body), {
        params: Promise.resolve({ projectId: PROJECT_KEY, sprintId }),
      })
      return { status: response.status, body: await response.json() }
    }
    const dayOf = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY

    it('rolls stale planned dates forward to the interval containing today when none are given', async () => {
      const now = new Date()
      const plannedStart = new Date(now.getTime() - 100 * DAY)
      const { body: created } = await createSprint({
        startDate: plannedStart.toISOString(),
        endDate: new Date(now.getTime() - 86 * DAY).toISOString(),
      })

      const { status, body } = await startSprint(created.id)

      expect(status).toBe(200)
      const start = new Date(body.startDate)
      const end = new Date(body.endDate)
      expect(dayOf(now) - dayOf(start)).toBeGreaterThanOrEqual(0)
      expect(dayOf(now) - dayOf(start)).toBeLessThan(14)
      expect((dayOf(start) - dayOf(plannedStart)) % 14).toBe(0)
      expect(dayOf(end) - dayOf(start)).toBe(14)
    })

    it('uses the dates it is given, even if they are in the past', async () => {
      const now = Date.now()
      const { body: created } = await createSprint({})
      const startDate = new Date(now - 30 * DAY).toISOString()
      const endDate = new Date(now - 16 * DAY).toISOString()

      const { body } = await startSprint(created.id, { startDate, endDate })

      expect(body.startDate).toBe(startDate)
      expect(body.endDate).toBe(endDate)
    })

    it('keeps planned dates that still include today', async () => {
      const now = Date.now()
      const startDate = new Date(now - 2 * DAY).toISOString()
      const endDate = new Date(now + 12 * DAY).toISOString()
      const { body: created } = await createSprint({ startDate, endDate })

      const { body } = await startSprint(created.id)

      expect(body.startDate).toBe(startDate)
      expect(body.endDate).toBe(endDate)
    })
  })

  describe('POST /sprints/[sprintId]/complete', () => {
    async function activeSprintWithOpenTicket(name: string, startDate: Date, endDate: Date) {
      const column = await db.column.create({
        data: { name: 'To Do', order: 0, projectId: PROJECT_ID },
      })
      const { body: sprint } = await createSprint({ name })
      await db.sprint.update({
        where: { id: sprint.id },
        data: { status: 'active', startDate, endDate },
      })
      await db.ticket.create({
        data: {
          number: 1,
          title: 'Unfinished',
          order: 0,
          projectId: PROJECT_ID,
          columnId: column.id,
          sprintId: sprint.id,
        },
      })
      return sprint.id as string
    }

    it('names the automatically created next sprint "Sprint N", not after the old sprint', async () => {
      const now = Date.now()
      const sprintId = await activeSprintWithOpenTicket(
        'Jira Inspiration',
        new Date(now - 14 * DAY),
        new Date(now - 1 * DAY),
      )

      const { status, body } = await completeSprint(sprintId, {
        action: 'close_to_next',
        createNextSprint: true,
      })

      expect(status).toBe(200)
      expect(body.nextSprint.name).toBe('Sprint 2')
      expect(body.nextSprint.number).toBe(2)
    })

    it('starts the next sprint where the old one ended when that was recent', async () => {
      const now = Date.now()
      const oldEnd = new Date(now - 1 * DAY)
      const sprintId = await activeSprintWithOpenTicket('Recent', new Date(now - 15 * DAY), oldEnd)

      const { body } = await completeSprint(sprintId, {
        action: 'close_to_next',
        createNextSprint: true,
      })

      const start = new Date(body.nextSprint.startDate)
      expect(start.toDateString()).toBe(oldEnd.toDateString())
    })

    it('rolls the next sprint forward to the interval containing today when the old one ended long ago', async () => {
      const now = new Date()
      // Ended 100 days ago; default interval is 14 days
      const oldEnd = new Date(now.getTime() - 100 * DAY)
      const sprintId = await activeSprintWithOpenTicket(
        'Stale',
        new Date(now.getTime() - 114 * DAY),
        oldEnd,
      )

      const { body } = await completeSprint(sprintId, {
        action: 'close_to_next',
        createNextSprint: true,
      })

      const start = new Date(body.nextSprint.startDate)
      const end = new Date(body.nextSprint.endDate)
      const dayOf = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY
      // Today falls inside [start, start + 14 days)
      expect(dayOf(now) - dayOf(start)).toBeGreaterThanOrEqual(0)
      expect(dayOf(now) - dayOf(start)).toBeLessThan(14)
      // A whole number of 14-day intervals after the old sprint's end
      expect((dayOf(start) - dayOf(oldEnd)) % 14).toBe(0)
      expect(dayOf(end) - dayOf(start)).toBe(14)
    })
  })
})
