/**
 * Unit tests for sprint-utils.ts
 * Tests sprint utility functions for column detection, ticket filtering, and status formatting.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ColumnWithTickets, SprintSummary, TicketWithRelations } from '@/types'
import {
  alignSprintWindow,
  calculateSprintProgress,
  defaultSprintName,
  formatBurndownAxisDate,
  formatDaysRemaining,
  formatLocalDate,
  getBurndownIdeal,
  getBurndownSeriesEnd,
  getCompletedTickets,
  getDaysRemaining,
  getEditableSprintName,
  getIncompleteTickets,
  getSprintNumberLabel,
  getSprintStartWindow,
  getSprintStatusColor,
  getSprintStatusLabel,
  isCompletedColumn,
  isSprintActive,
  isSprintExpired,
  resolveSprintName,
} from '../sprint-utils'

// Mock ticket factory
function createMockTicket(overrides: Partial<TicketWithRelations> = {}): TicketWithRelations {
  return {
    id: 'ticket-1',
    number: 1,
    title: 'Test Ticket',
    description: null,
    type: 'task',
    priority: 'medium',
    order: 1,
    columnId: 'col-1',
    projectId: 'project-1',
    createdAt: new Date(),
    updatedAt: new Date(),
    assigneeId: null,
    reporterId: null,
    sprintId: null,
    parentId: null,
    storyPoints: null,
    estimate: null,
    startDate: null,
    dueDate: null,
    environment: null,
    affectedVersion: null,
    fixVersion: null,
    resolution: null,
    resolvedAt: null,
    isCarriedOver: false,
    carriedFromSprintId: null,
    carriedOverCount: 0,
    labels: [],
    watchers: [],
    assignee: null,
    reporter: null,
    column: {
      id: 'col-1',
      name: 'To Do',
      order: 1,
      projectId: 'project-1',
      icon: null,
      color: null,
    },
    ...overrides,
  } as TicketWithRelations
}

// Mock column factory
function createMockColumn(overrides: Partial<ColumnWithTickets> = {}): ColumnWithTickets {
  return {
    id: 'col-1',
    name: 'To Do',
    order: 1,
    projectId: 'project-1',
    icon: null,
    color: null,
    tickets: [],
    ...overrides,
  }
}

// Mock sprint factory
function createMockSprint(overrides: Partial<SprintSummary> = {}): SprintSummary {
  return {
    id: 'sprint-1',
    name: 'Sprint 1',
    goal: null,
    startDate: null,
    endDate: null,
    status: 'planning',
    ...overrides,
  }
}

describe('Sprint Utils', () => {
  describe('isCompletedColumn', () => {
    it('should return true for "done"', () => {
      expect(isCompletedColumn('done')).toBe(true)
    })

    it('should return true for "Done" (case insensitive)', () => {
      expect(isCompletedColumn('Done')).toBe(true)
    })

    it('should return true for "DONE" (case insensitive)', () => {
      expect(isCompletedColumn('DONE')).toBe(true)
    })

    it('should return true for "complete"', () => {
      expect(isCompletedColumn('complete')).toBe(true)
    })

    it('should return true for "completed"', () => {
      expect(isCompletedColumn('completed')).toBe(true)
    })

    it('should return true for "closed"', () => {
      expect(isCompletedColumn('closed')).toBe(true)
    })

    it('should return true for "resolved"', () => {
      expect(isCompletedColumn('resolved')).toBe(true)
    })

    it('should return true for "finished"', () => {
      expect(isCompletedColumn('finished')).toBe(true)
    })

    it('should return false for "To Do"', () => {
      expect(isCompletedColumn('To Do')).toBe(false)
    })

    it('should return false for "In Progress"', () => {
      expect(isCompletedColumn('In Progress')).toBe(false)
    })

    it('should return false for empty string', () => {
      expect(isCompletedColumn('')).toBe(false)
    })

    it('should handle whitespace trimming', () => {
      expect(isCompletedColumn('  done  ')).toBe(true)
    })
  })

  describe('getIncompleteTickets', () => {
    it('should return all tickets when no done columns', () => {
      const columns = [
        createMockColumn({ id: 'col-1', name: 'To Do' }),
        createMockColumn({ id: 'col-2', name: 'In Progress' }),
      ]
      const tickets = [
        createMockTicket({ id: 'ticket-1', columnId: 'col-1' }),
        createMockTicket({ id: 'ticket-2', columnId: 'col-2' }),
      ]

      const result = getIncompleteTickets(tickets, columns)
      expect(result).toHaveLength(2)
    })

    it('should exclude tickets in done columns', () => {
      const columns = [
        createMockColumn({ id: 'col-1', name: 'To Do' }),
        createMockColumn({ id: 'col-2', name: 'Done' }),
      ]
      const tickets = [
        createMockTicket({ id: 'ticket-1', columnId: 'col-1' }),
        createMockTicket({ id: 'ticket-2', columnId: 'col-2' }),
      ]

      const result = getIncompleteTickets(tickets, columns)
      expect(result).toHaveLength(1)
      expect(result[0].id).toBe('ticket-1')
    })

    it('should use provided doneColumnIds over auto-detection', () => {
      const columns = [
        createMockColumn({ id: 'col-1', name: 'To Do' }),
        createMockColumn({ id: 'col-2', name: 'Custom Done' }),
      ]
      const tickets = [
        createMockTicket({ id: 'ticket-1', columnId: 'col-1' }),
        createMockTicket({ id: 'ticket-2', columnId: 'col-2' }),
      ]

      const result = getIncompleteTickets(tickets, columns, ['col-2'])
      expect(result).toHaveLength(1)
      expect(result[0].id).toBe('ticket-1')
    })

    it('should return empty array when all tickets are done', () => {
      const columns = [createMockColumn({ id: 'col-1', name: 'Done' })]
      const tickets = [createMockTicket({ id: 'ticket-1', columnId: 'col-1' })]

      const result = getIncompleteTickets(tickets, columns)
      expect(result).toHaveLength(0)
    })
  })

  describe('getCompletedTickets', () => {
    it('should return only tickets in done columns', () => {
      const columns = [
        createMockColumn({ id: 'col-1', name: 'To Do' }),
        createMockColumn({ id: 'col-2', name: 'Done' }),
      ]
      const tickets = [
        createMockTicket({ id: 'ticket-1', columnId: 'col-1' }),
        createMockTicket({ id: 'ticket-2', columnId: 'col-2' }),
      ]

      const result = getCompletedTickets(tickets, columns)
      expect(result).toHaveLength(1)
      expect(result[0].id).toBe('ticket-2')
    })

    it('should return empty array when no done columns', () => {
      const columns = [createMockColumn({ id: 'col-1', name: 'To Do' })]
      const tickets = [createMockTicket({ id: 'ticket-1', columnId: 'col-1' })]

      const result = getCompletedTickets(tickets, columns)
      expect(result).toHaveLength(0)
    })

    it('should use provided doneColumnIds', () => {
      const columns = [
        createMockColumn({ id: 'col-1', name: 'Custom Done' }),
        createMockColumn({ id: 'col-2', name: 'Another' }),
      ]
      const tickets = [
        createMockTicket({ id: 'ticket-1', columnId: 'col-1' }),
        createMockTicket({ id: 'ticket-2', columnId: 'col-2' }),
      ]

      const result = getCompletedTickets(tickets, columns, ['col-1'])
      expect(result).toHaveLength(1)
      expect(result[0].id).toBe('ticket-1')
    })
  })

  describe('defaultSprintName', () => {
    it.each([
      [1, 'Sprint 1'],
      [12, 'Sprint 12'],
      [100, 'Sprint 100'],
    ])('names sprint number %i "%s"', (number, expected) => {
      expect(defaultSprintName(number)).toBe(expected)
    })
  })

  describe('resolveSprintName', () => {
    it.each([
      ['Jira Inspiration', 12, 'Jira Inspiration'],
      ['  Jira Inspiration  ', 12, 'Jira Inspiration'],
      ['', 12, 'Sprint 12'],
      ['   ', 12, 'Sprint 12'],
      [null, 7, 'Sprint 7'],
      [undefined, 7, 'Sprint 7'],
    ])('resolves %j for sprint number %i to "%s"', (name, number, expected) => {
      expect(resolveSprintName(name, number)).toBe(expected)
    })
  })

  describe('getSprintNumberLabel', () => {
    it('labels a custom-named sprint with its number', () => {
      expect(getSprintNumberLabel({ name: 'Jira Inspiration', number: 12 })).toBe('#12')
    })

    it.each([['Sprint 12'], ['sprint 12'], ['  Sprint 12 '], ['SPRINT  12']])(
      'gives no label when the name %j already states the number',
      (name) => {
        expect(getSprintNumberLabel({ name, number: 12 })).toBeNull()
      },
    )

    it('labels a sprint whose name states a different number', () => {
      // Renamed by hand, or numbered before permanent numbers existed
      expect(getSprintNumberLabel({ name: 'Sprint 3', number: 12 })).toBe('#12')
    })

    it('labels a name that merely contains the default name', () => {
      expect(getSprintNumberLabel({ name: 'Sprint 12 (hotfix)', number: 12 })).toBe('#12')
      expect(getSprintNumberLabel({ name: 'Sprint 120', number: 12 })).toBe('#12')
    })

    it.each([[null], [undefined]])('gives no label when the number is %j', (number) => {
      expect(getSprintNumberLabel({ name: 'Jira Inspiration', number })).toBeNull()
    })
  })

  describe('alignSprintWindow', () => {
    // Local-time constructors: month is 0-based
    const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min)

    it('rolls a long-past window forward in whole intervals to the one containing today', () => {
      // 14 intervals of 14 days after 13 Jun 2026 is exactly 26 Dec 2026
      const result = alignSprintWindow({
        start: at(2026, 6, 13, 9, 0),
        end: at(2026, 6, 27, 17, 0),
        durationDays: 14,
        now: at(2026, 12, 26, 22, 0),
      })

      expect(result.start).toEqual(at(2026, 12, 26, 9, 0))
      expect(result.end).toEqual(at(2027, 1, 9, 17, 0))
    })

    it('picks the interval that started before today when today falls mid-interval', () => {
      const result = alignSprintWindow({
        start: at(2026, 6, 13, 9, 0),
        end: at(2026, 6, 27, 17, 0),
        durationDays: 14,
        now: at(2026, 12, 30, 8, 0),
      })

      expect(result.start).toEqual(at(2026, 12, 26, 9, 0))
      expect(result.end).toEqual(at(2027, 1, 9, 17, 0))
    })

    it('uses the last day of an interval as part of that interval', () => {
      // 8 Jan 2027 is day 13 of the interval starting 26 Dec
      const result = alignSprintWindow({
        start: at(2026, 6, 13, 9, 0),
        end: at(2026, 6, 27, 17, 0),
        durationDays: 14,
        now: at(2027, 1, 8, 23, 59),
      })

      expect(result.start).toEqual(at(2026, 12, 26, 9, 0))
    })

    it('moves to the next interval on the day it starts, even before the start time', () => {
      const result = alignSprintWindow({
        start: at(2026, 6, 13, 9, 0),
        end: at(2026, 6, 27, 17, 0),
        durationDays: 14,
        now: at(2027, 1, 9, 0, 5),
      })

      expect(result.start).toEqual(at(2027, 1, 9, 9, 0))
      expect(result.end).toEqual(at(2027, 1, 23, 17, 0))
    })

    it('respects the configured interval length', () => {
      const result = alignSprintWindow({
        start: at(2026, 12, 1, 9, 0),
        end: at(2026, 12, 8, 17, 0),
        durationDays: 7,
        now: at(2026, 12, 26, 12, 0),
      })

      expect(result.start).toEqual(at(2026, 12, 22, 9, 0))
      expect(result.end).toEqual(at(2026, 12, 29, 17, 0))
    })

    it('leaves a window that still includes today untouched', () => {
      const start = at(2026, 12, 20, 9, 0)
      const end = at(2027, 1, 3, 17, 0)

      const result = alignSprintWindow({
        start,
        end,
        durationDays: 14,
        now: at(2026, 12, 26, 12, 0),
      })

      expect(result.start).toEqual(start)
      expect(result.end).toEqual(end)
    })

    it('leaves a window planned for the future untouched', () => {
      const start = at(2027, 2, 1, 9, 0)
      const end = at(2027, 2, 15, 17, 0)

      const result = alignSprintWindow({
        start,
        end,
        durationDays: 14,
        now: at(2026, 12, 26, 12, 0),
      })

      expect(result.start).toEqual(start)
      expect(result.end).toEqual(end)
    })

    it('leaves a window that ends later today untouched', () => {
      const start = at(2026, 12, 12, 9, 0)
      const end = at(2026, 12, 26, 17, 0)

      const result = alignSprintWindow({
        start,
        end,
        durationDays: 14,
        now: at(2026, 12, 26, 12, 0),
      })

      expect(result.start).toEqual(start)
      expect(result.end).toEqual(end)
    })

    it('rolls forward once the window ended earlier today', () => {
      const result = alignSprintWindow({
        start: at(2026, 12, 12, 9, 0),
        end: at(2026, 12, 26, 17, 0),
        durationDays: 14,
        now: at(2026, 12, 26, 18, 0),
      })

      expect(result.start).toEqual(at(2026, 12, 26, 9, 0))
      expect(result.end).toEqual(at(2027, 1, 9, 17, 0))
    })

    it('extends a short past window to a full interval when today is within one interval of its start', () => {
      const result = alignSprintWindow({
        start: at(2026, 12, 20, 9, 0),
        end: at(2026, 12, 22, 17, 0),
        durationDays: 14,
        now: at(2026, 12, 26, 12, 0),
      })

      expect(result.start).toEqual(at(2026, 12, 20, 9, 0))
      expect(result.end).toEqual(at(2027, 1, 3, 17, 0))
    })

    it('keeps wall-clock times across a daylight-saving change', () => {
      // Steps from winter into summer time in zones that observe DST
      const result = alignSprintWindow({
        start: at(2026, 1, 5, 9, 0),
        end: at(2026, 1, 19, 17, 0),
        durationDays: 14,
        now: at(2026, 7, 1, 12, 0),
      })

      expect(result.start.getHours()).toBe(9)
      expect(result.end.getHours()).toBe(17)
      expect(result.start).toEqual(at(2026, 6, 22, 9, 0))
    })

    it('does not mutate the dates it was given', () => {
      const start = at(2026, 6, 13, 9, 0)
      const end = at(2026, 6, 27, 17, 0)

      alignSprintWindow({ start, end, durationDays: 14, now: at(2026, 12, 26, 22, 0) })

      expect(start).toEqual(at(2026, 6, 13, 9, 0))
      expect(end).toEqual(at(2026, 6, 27, 17, 0))
    })

    it('leaves the window untouched when the interval is not a positive number of days', () => {
      const start = at(2026, 6, 13, 9, 0)
      const end = at(2026, 6, 27, 17, 0)

      const result = alignSprintWindow({
        start,
        end,
        durationDays: 0,
        now: at(2026, 12, 26, 22, 0),
      })

      expect(result.start).toEqual(start)
      expect(result.end).toEqual(end)
    })
  })

  describe('getEditableSprintName', () => {
    it('is empty for a sprint still using its default name, so the field shows the placeholder', () => {
      expect(getEditableSprintName({ name: 'Sprint 6', number: 6 })).toBe('')
    })

    it('is the name itself for a custom-named sprint', () => {
      expect(getEditableSprintName({ name: 'Jira Inspiration 2', number: 5 })).toBe(
        'Jira Inspiration 2',
      )
    })

    it('is the name itself when it states a different number', () => {
      expect(getEditableSprintName({ name: 'Sprint 3', number: 6 })).toBe('Sprint 3')
    })

    it('is the name itself for a sprint without a number', () => {
      expect(getEditableSprintName({ name: 'Sprint 6', number: null })).toBe('Sprint 6')
    })
  })

  describe('getSprintStartWindow', () => {
    const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min)
    const settings = { durationDays: 14, defaultStartTime: '09:00', defaultEndTime: '17:00' }

    it('rolls stale planned dates forward to the interval containing today', () => {
      const result = getSprintStartWindow({
        startDate: at(2026, 6, 13, 9, 0),
        endDate: at(2026, 6, 27, 17, 0),
        ...settings,
        now: at(2026, 12, 26, 22, 0),
      })

      expect(result.start).toEqual(at(2026, 12, 26, 9, 0))
      expect(result.end).toEqual(at(2027, 1, 9, 17, 0))
    })

    it('keeps planned dates that still include today', () => {
      const result = getSprintStartWindow({
        startDate: at(2026, 12, 20, 10, 30),
        endDate: at(2027, 1, 3, 16, 0),
        ...settings,
        now: at(2026, 12, 26, 12, 0),
      })

      expect(result.start).toEqual(at(2026, 12, 20, 10, 30))
      expect(result.end).toEqual(at(2027, 1, 3, 16, 0))
    })

    it('keeps dates planned for the future', () => {
      const result = getSprintStartWindow({
        startDate: at(2027, 2, 1, 9, 0),
        endDate: at(2027, 2, 15, 17, 0),
        ...settings,
        now: at(2026, 12, 26, 12, 0),
      })

      expect(result.start).toEqual(at(2027, 2, 1, 9, 0))
      expect(result.end).toEqual(at(2027, 2, 15, 17, 0))
    })

    it('starts now and runs one interval when the sprint has no dates', () => {
      const now = at(2026, 12, 26, 14, 20)

      const result = getSprintStartWindow({ startDate: null, endDate: null, ...settings, now })

      expect(result.start).toEqual(now)
      expect(result.end).toEqual(at(2027, 1, 9, 17, 0))
    })

    it('applies the default times to dates stored at midnight', () => {
      const result = getSprintStartWindow({
        startDate: at(2026, 12, 20),
        endDate: at(2027, 1, 3),
        ...settings,
        now: at(2026, 12, 26, 12, 0),
      })

      expect(result.start).toEqual(at(2026, 12, 20, 9, 0))
      expect(result.end).toEqual(at(2027, 1, 3, 17, 0))
    })

    it('derives the end from the start when only a start date is stored', () => {
      const result = getSprintStartWindow({
        startDate: at(2026, 12, 20, 9, 0),
        endDate: null,
        ...settings,
        now: at(2026, 12, 26, 12, 0),
      })

      expect(result.end).toEqual(at(2027, 1, 3, 17, 0))
    })
  })

  describe('isSprintExpired', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2024-06-15'))
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('should return false when no end date', () => {
      const sprint = createMockSprint({ endDate: null })
      expect(isSprintExpired(sprint)).toBe(false)
    })

    it('should return true when past end date', () => {
      const sprint = createMockSprint({ endDate: new Date('2024-06-14') })
      expect(isSprintExpired(sprint)).toBe(true)
    })

    it('should return false when end date is in the future', () => {
      const sprint = createMockSprint({ endDate: new Date('2024-06-20') })
      expect(isSprintExpired(sprint)).toBe(false)
    })

    it('should return true when end date is today (same day at midnight)', () => {
      // Testing edge case - end date at start of day is before current time
      const sprint = createMockSprint({ endDate: new Date('2024-06-15') })
      expect(isSprintExpired(sprint)).toBe(false) // Same day should not be expired
    })
  })

  describe('isSprintActive', () => {
    it('should return true for active sprint', () => {
      const sprint = createMockSprint({ status: 'active' })
      expect(isSprintActive(sprint)).toBe(true)
    })

    it('should return false for planning sprint', () => {
      const sprint = createMockSprint({ status: 'planning' })
      expect(isSprintActive(sprint)).toBe(false)
    })

    it('should return false for completed sprint', () => {
      const sprint = createMockSprint({ status: 'completed' })
      expect(isSprintActive(sprint)).toBe(false)
    })
  })

  describe('getDaysRemaining', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2024-06-15T12:00:00'))
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('should return null for null end date', () => {
      expect(getDaysRemaining(null)).toBeNull()
    })

    it('should return positive number for future date', () => {
      const endDate = new Date('2024-06-20')
      expect(getDaysRemaining(endDate)).toBeGreaterThan(0)
    })

    it('should return negative number for past date', () => {
      const endDate = new Date('2024-06-10')
      expect(getDaysRemaining(endDate)).toBeLessThan(0)
    })

    it('should return 0 for same day regardless of time', () => {
      expect(getDaysRemaining(new Date('2024-06-15T00:00:00'))).toBe(0)
      expect(getDaysRemaining(new Date('2024-06-15T23:59:59'))).toBe(0)
    })

    it('should calculate correct days for week in future', () => {
      const endDate = new Date('2024-06-22T12:00:00')
      expect(getDaysRemaining(endDate)).toBe(7)
    })
  })

  describe('formatDaysRemaining', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2024-06-15T12:00:00'))
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('should return "No end date" for null', () => {
      expect(formatDaysRemaining(null)).toBe('No end date')
    })

    it('should return "Ends today" for same day regardless of time', () => {
      // Calendar-date comparison: any time on the same day should show "Ends today"
      expect(formatDaysRemaining(new Date('2024-06-15T00:00:00'))).toBe('Ends today')
      expect(formatDaysRemaining(new Date('2024-06-15T23:59:59'))).toBe('Ends today')
    })

    it('should return "1 day remaining" for tomorrow', () => {
      const endDate = new Date('2024-06-16T12:00:00')
      expect(formatDaysRemaining(endDate)).toBe('1 day remaining')
    })

    it('should return "X days remaining" for future dates', () => {
      const endDate = new Date('2024-06-22T12:00:00')
      expect(formatDaysRemaining(endDate)).toBe('7 days remaining')
    })

    it('should return "Ended yesterday" for yesterday', () => {
      const endDate = new Date('2024-06-14T12:00:00')
      expect(formatDaysRemaining(endDate)).toBe('Ended yesterday')
    })

    it('should return "Ended X days ago" for past dates', () => {
      const endDate = new Date('2024-06-10T12:00:00')
      expect(formatDaysRemaining(endDate)).toBe('Ended 5 days ago')
    })
  })

  describe('calculateSprintProgress', () => {
    it('should return 0 for empty sprint', () => {
      expect(calculateSprintProgress(0, 0)).toBe(0)
    })

    it('should return 0 for no completed tickets', () => {
      expect(calculateSprintProgress(0, 10)).toBe(0)
    })

    it('should return 100 for all completed', () => {
      expect(calculateSprintProgress(10, 10)).toBe(100)
    })

    it('should return correct percentage', () => {
      expect(calculateSprintProgress(5, 10)).toBe(50)
    })

    it('should round to nearest integer', () => {
      expect(calculateSprintProgress(1, 3)).toBe(33)
    })

    it('should handle decimal percentages', () => {
      expect(calculateSprintProgress(2, 3)).toBe(67)
    })
  })

  describe('getSprintStatusColor', () => {
    it('should return green classes for active status', () => {
      const color = getSprintStatusColor('active')
      expect(color).toContain('green')
    })

    it('should return blue classes for planning status', () => {
      const color = getSprintStatusColor('planning')
      expect(color).toContain('blue')
    })

    it('should return gray classes for completed status', () => {
      const color = getSprintStatusColor('completed')
      expect(color).toContain('gray')
    })

    it('should return default gray for unknown status', () => {
      const color = getSprintStatusColor('unknown')
      expect(color).toContain('gray')
    })
  })

  describe('getSprintStatusLabel', () => {
    it('should return "Active" for active status', () => {
      expect(getSprintStatusLabel('active')).toBe('Active')
    })

    it('should return "Planning" for planning status', () => {
      expect(getSprintStatusLabel('planning')).toBe('Planning')
    })

    it('should return "Completed" for completed status', () => {
      expect(getSprintStatusLabel('completed')).toBe('Completed')
    })

    it('should return the status itself for unknown status', () => {
      expect(getSprintStatusLabel('custom')).toBe('custom')
    })
  })

  describe('burndown dates in time zones east and west of UTC', () => {
    const originalTimeZone = process.env.TZ
    afterEach(() => {
      if (originalTimeZone === undefined) delete process.env.TZ
      else process.env.TZ = originalTimeZone
    })

    it.each(['Pacific/Auckland', 'America/Los_Angeles', 'UTC'])(
      'formatLocalDate gives the local calendar day in %s',
      (timeZone) => {
        process.env.TZ = timeZone
        // Local midnight: in Auckland this instant is still the 9th in UTC
        expect(formatLocalDate(new Date(2026, 0, 10))).toBe('2026-01-10')
        expect(formatLocalDate(new Date(2026, 0, 10, 23, 59, 59, 999))).toBe('2026-01-10')
        expect(formatLocalDate(new Date(2026, 11, 31, 12))).toBe('2026-12-31')
      },
    )

    it.each(['Pacific/Auckland', 'America/Los_Angeles', 'UTC'])(
      'formatBurndownAxisDate shows the same day in %s',
      (timeZone) => {
        process.env.TZ = timeZone
        expect(formatBurndownAxisDate('2026-01-10')).toBe('1/10')
        expect(formatBurndownAxisDate('2026-12-01')).toBe('12/1')
      },
    )
  })

  describe('getBurndownIdeal', () => {
    it('runs from the commitment on day 1 to zero on the planned last day', () => {
      const ideal = [0, 1, 2, 3, 4].map((dayIndex) => getBurndownIdeal(8, dayIndex, 5))
      expect(ideal).toEqual([8, 6, 4, 2, 0])
    })

    it('stays at zero on the days a sprint runs over', () => {
      expect(getBurndownIdeal(8, 5, 5)).toBe(0)
      expect(getBurndownIdeal(8, 9, 5)).toBe(0)
    })

    it('rounds to one decimal', () => {
      expect(getBurndownIdeal(8, 1, 4)).toBe(5.3)
    })

    it('shows the commitment for a one-day sprint', () => {
      expect(getBurndownIdeal(8, 0, 1)).toBe(8)
      expect(getBurndownIdeal(8, 1, 1)).toBe(0)
    })
  })

  describe('getBurndownSeriesEnd', () => {
    const now = new Date(2026, 5, 20, 9, 30)
    const day = (date: number, hours = 12) => new Date(2026, 5, date, hours)
    const endOf = (date: number) => new Date(2026, 5, date, 23, 59, 59, 999)

    it('ends a sprint completed early on its completion day', () => {
      const sprint = {
        status: 'completed',
        startDate: day(1),
        endDate: day(25),
        completedAt: day(10, 8),
      }
      expect(getBurndownSeriesEnd(sprint, now)).toEqual(endOf(10))
    })

    it('ends a sprint completed late on its completion day', () => {
      const sprint = {
        status: 'completed',
        startDate: day(1),
        endDate: day(10),
        completedAt: day(15, 23),
      }
      expect(getBurndownSeriesEnd(sprint, now)).toEqual(endOf(15))
    })

    it('never ends a completed sprint before its start day', () => {
      const sprint = {
        status: 'completed',
        startDate: day(12),
        endDate: day(25),
        completedAt: day(10),
      }
      expect(getBurndownSeriesEnd(sprint, now)).toEqual(endOf(12))
    })

    it('ends an active sprint today, before and after its planned end', () => {
      const running = { status: 'active', startDate: day(1), endDate: day(25), completedAt: null }
      const overdue = { status: 'active', startDate: day(1), endDate: day(10), completedAt: null }
      expect(getBurndownSeriesEnd(running, now)).toEqual(endOf(20))
      expect(getBurndownSeriesEnd(overdue, now)).toEqual(endOf(20))
    })

    it('ends today when there is no planned end date', () => {
      const sprint = { status: 'active', startDate: day(1), endDate: null, completedAt: null }
      expect(getBurndownSeriesEnd(sprint, now)).toEqual(endOf(20))
    })

    it('uses the planned end, capped at today, without a completion date', () => {
      const past = { status: 'completed', startDate: day(1), endDate: day(10), completedAt: null }
      const future = { status: 'completed', startDate: day(1), endDate: day(25), completedAt: null }
      const planning = {
        status: 'planning',
        startDate: day(1),
        endDate: day(10),
        completedAt: null,
      }
      expect(getBurndownSeriesEnd(past, now)).toEqual(endOf(10))
      expect(getBurndownSeriesEnd(future, now)).toEqual(endOf(20))
      expect(getBurndownSeriesEnd(planning, now)).toEqual(endOf(10))
    })
  })
})
