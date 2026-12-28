/**
 * Integration tests for the date range of the burndown series (real test
 * database, auth mocked): the series ends when the sprint ended, not on the
 * planned end date.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const PROJECT_ID = 'burndown-range-test-project'
const PROJECT_KEY = 'BRANGE'
const SPRINT_ID = 'burndown-range-test-sprint'
const TODO = 'burndown-range-col-todo'
const DONE = 'burndown-range-col-done'
const DONE_TICKET = 'burndown-range-ticket-done'
const OPEN_TICKET = 'burndown-range-ticket-open'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'burndown-range-test-user', name: 'Tester' }),
  requireProjectByKey: vi.fn().mockResolvedValue('burndown-range-test-project'),
  requirePermission: vi.fn().mockResolvedValue(undefined),
  requireMembership: vi.fn().mockResolvedValue(undefined),
}))

import { GET as BURNDOWN } from '../[sprintId]/burndown/route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const routeParams = { params: Promise.resolve({ projectId: PROJECT_KEY, sprintId: SPRINT_ID }) }

/** Noon, `days` days before today (local time, so DST changes cannot shift the day). */
function daysAgo(days: number): Date {
  const date = new Date()
  date.setDate(date.getDate() - days)
  date.setHours(12, 0, 0, 0)
  return date
}

/** The date string the route reports for a day: its calendar date in local time. */
function dateLabel(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

interface DataPoint {
  date: string
  day: number
  ideal: number
  remaining: number
  scope: number
  completed: number
}

async function burndown(): Promise<DataPoint[]> {
  const response = await BURNDOWN(new Request('http://localhost/api?unit=points'), routeParams)
  expect(response.status).toBe(200)
  return (await response.json()).dataPoints
}

/**
 * A sprint with one ticket finished on its second day (3 points) and one
 * unfinished ticket (5 points), both in the sprint since it started.
 */
async function seedSprint(sprint: {
  status: 'active' | 'completed'
  startDate: Date
  endDate: Date
  completedAt?: Date
}) {
  await db.project.create({ data: { id: PROJECT_ID, name: 'Range', key: PROJECT_KEY } })
  await db.column.createMany({
    data: [
      { id: TODO, name: 'To Do', order: 0, projectId: PROJECT_ID },
      { id: DONE, name: 'Done', order: 1, projectId: PROJECT_ID },
    ],
  })
  await db.sprint.create({
    data: { id: SPRINT_ID, name: 'Sprint 1', number: 1, projectId: PROJECT_ID, ...sprint },
  })
  const resolvedAt = new Date(sprint.startDate)
  resolvedAt.setDate(resolvedAt.getDate() + 1)
  await db.ticket.createMany({
    data: [
      {
        id: DONE_TICKET,
        number: 1,
        title: 'Finished',
        order: 0,
        storyPoints: 3,
        projectId: PROJECT_ID,
        columnId: DONE,
        sprintId: SPRINT_ID,
        resolution: 'Done',
        resolvedAt,
        createdAt: sprint.startDate,
      },
      {
        id: OPEN_TICKET,
        number: 2,
        title: 'Unfinished',
        order: 0,
        storyPoints: 5,
        projectId: PROJECT_ID,
        columnId: TODO,
        sprintId: SPRINT_ID,
        createdAt: sprint.startDate,
      },
    ],
  })
  await db.ticketSprintHistory.createMany({
    data: [DONE_TICKET, OPEN_TICKET].map((ticketId) => ({
      ticketId,
      sprintId: SPRINT_ID,
      entryType: 'added' as const,
      addedAt: sprint.startDate,
      // Completing a sprint closes the rows of its tickets at that moment
      ...(sprint.completedAt && {
        removedAt: sprint.completedAt,
        exitStatus: ticketId === DONE_TICKET ? ('completed' as const) : ('carried_over' as const),
      }),
    })),
  })
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT_ID } })
}

describe('burndown date range', () => {
  beforeEach(cleanup)
  afterEach(cleanup)

  it('stops at the completion date of a sprint completed before its planned end', async () => {
    // Day 1 was 10 days ago, completed 3 days ago (day 8), planned to end in 4 days (day 15)
    await seedSprint({
      status: 'completed',
      startDate: daysAgo(10),
      endDate: daysAgo(-4),
      completedAt: daysAgo(3),
    })

    const points = await burndown()

    expect(points).toHaveLength(8)
    expect(points[0].date).toBe(dateLabel(daysAgo(10)))
    expect(points.at(-1)).toMatchObject({
      date: dateLabel(daysAgo(3)),
      day: 8,
      scope: 8,
      completed: 3,
      remaining: 5,
    })
    // The guideline still aims at the planned last day (day 15: 14 steps from
    // day 1), so it is well above zero when the series stops on day 8
    expect(points[0].ideal).toBe(8)
    expect(points.at(-1)?.ideal).toBeCloseTo(8 - (8 * 7) / 14, 1)
  })

  it('runs to the completion date of a sprint completed after its planned end', async () => {
    // Planned to end 6 days ago (day 5), completed 2 days ago (day 9)
    await seedSprint({
      status: 'completed',
      startDate: daysAgo(10),
      endDate: daysAgo(6),
      completedAt: daysAgo(2),
    })

    const points = await burndown()

    expect(points).toHaveLength(9)
    expect(points.at(-1)).toMatchObject({
      date: dateLabel(daysAgo(2)),
      day: 9,
      scope: 8,
      remaining: 5,
    })
    // The guideline reaches zero on the planned last day (day 5), not the day
    // after, and stays there for the days the sprint ran over
    expect(points.slice(0, 5).map((point) => point.ideal)).toEqual([8, 6, 4, 2, 0])
    expect(points.slice(5).map((point) => point.ideal)).toEqual([0, 0, 0, 0])
  })

  it('runs to today for an active sprint that is past its planned end', async () => {
    // Planned to end 4 days ago (day 7), still active today (day 11)
    await seedSprint({ status: 'active', startDate: daysAgo(10), endDate: daysAgo(4) })

    const points = await burndown()

    expect(points).toHaveLength(11)
    expect(points.at(-1)).toMatchObject({
      date: dateLabel(daysAgo(0)),
      day: 11,
      scope: 8,
      remaining: 5,
    })
    expect(points.at(-1)?.ideal).toBe(0)
  })

  it('stops at today for an active sprint that has not reached its planned end', async () => {
    await seedSprint({ status: 'active', startDate: daysAgo(3), endDate: daysAgo(-10) })

    const points = await burndown()

    expect(points).toHaveLength(4)
    expect(points.at(-1)?.date).toBe(dateLabel(daysAgo(0)))
  })

  it('ends on the planned end date for a sprint completed on that day', async () => {
    await seedSprint({
      status: 'completed',
      startDate: daysAgo(10),
      endDate: daysAgo(3),
      completedAt: daysAgo(3),
    })

    const points = await burndown()

    expect(points).toHaveLength(8)
    expect(points.at(-1)?.date).toBe(dateLabel(daysAgo(3)))
  })

  // The route builds its days at local midnight. Formatting those with
  // toISOString() gives the UTC day, which east of UTC is the day before.
  describe.each(['Pacific/Auckland', 'America/Los_Angeles', 'UTC'])('in %s', (timeZone) => {
    const originalTimeZone = process.env.TZ

    beforeEach(() => {
      process.env.TZ = timeZone
    })
    afterEach(() => {
      if (originalTimeZone === undefined) delete process.env.TZ
      else process.env.TZ = originalTimeZone
    })

    it('labels each day with its local calendar date', async () => {
      await seedSprint({ status: 'active', startDate: daysAgo(3), endDate: daysAgo(-10) })

      const points = await burndown()

      expect(points.map((point) => point.date)).toEqual(
        [3, 2, 1, 0].map((days) => dateLabel(daysAgo(days))),
      )
    })

    it('brings the guideline to zero on the planned last day', async () => {
      // A 4-day sprint that ended yesterday and was completed today (day 5)
      await seedSprint({
        status: 'completed',
        startDate: daysAgo(4),
        endDate: daysAgo(1),
        completedAt: daysAgo(0),
      })

      const points = await burndown()

      expect(points.map((point) => point.ideal)).toEqual([8, 5.3, 2.7, 0, 0])
    })
  })
})
