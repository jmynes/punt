import type { ColumnWithTickets, SprintSummary, TicketWithRelations } from '@/types'

/**
 * Determine if a column represents "done" status based on its name.
 * Used for auto-detecting completed tickets when completing sprints.
 */
export function isCompletedColumn(columnName: string): boolean {
  const patterns = ['done', 'complete', 'completed', 'closed', 'resolved', 'finished']
  return patterns.includes(columnName.trim().toLowerCase())
}

/**
 * Get incomplete tickets for a sprint based on which columns are considered "done".
 */
export function getIncompleteTickets(
  tickets: TicketWithRelations[],
  columns: ColumnWithTickets[],
  doneColumnIds?: string[],
): TicketWithRelations[] {
  const completedIds =
    doneColumnIds ?? columns.filter((col) => isCompletedColumn(col.name)).map((col) => col.id)

  return tickets.filter((ticket) => !completedIds.includes(ticket.columnId))
}

/**
 * Get completed tickets for a sprint based on which columns are considered "done".
 */
export function getCompletedTickets(
  tickets: TicketWithRelations[],
  columns: ColumnWithTickets[],
  doneColumnIds?: string[],
): TicketWithRelations[] {
  const completedIds =
    doneColumnIds ?? columns.filter((col) => isCompletedColumn(col.name)).map((col) => col.id)

  return tickets.filter((ticket) => completedIds.includes(ticket.columnId))
}

/**
 * The name a sprint gets when none is given: "Sprint 12" for sprint number 12.
 */
export function defaultSprintName(number: number): string {
  return `Sprint ${number}`
}

/**
 * Resolve the name to store for a sprint: the trimmed name if one was given,
 * otherwise the default name for its number.
 */
export function resolveSprintName(name: string | null | undefined, number: number): string {
  const trimmed = name?.trim()
  return trimmed ? trimmed : defaultSprintName(number)
}

/**
 * The "#12" label shown beside a sprint's name, or null when there is nothing
 * to add: the sprint has no number yet, or its name already is "Sprint 12".
 */
export function getSprintNumberLabel(sprint: {
  name: string
  number?: number | null
}): string | null {
  if (sprint.number == null) return null
  const normalizedName = sprint.name.trim().replace(/\s+/g, ' ').toLowerCase()
  if (normalizedName === defaultSprintName(sprint.number).toLowerCase()) return null
  return `#${sprint.number}`
}

/**
 * The value to put in a sprint's name field. A sprint still using its default
 * name gets an empty field, so the default shows as the placeholder and typing
 * a name is optional.
 */
export function getEditableSprintName(sprint: { name: string; number?: number | null }): string {
  if (sprint.number == null) return sprint.name
  return getSprintNumberLabel(sprint) === null ? '' : sprint.name
}

/** Whole calendar days from `from` to `to`, in local time (DST-safe). */
function calendarDaysBetween(from: Date, to: Date): number {
  const fromDay = Date.UTC(from.getFullYear(), from.getMonth(), from.getDate())
  const toDay = Date.UTC(to.getFullYear(), to.getMonth(), to.getDate())
  return Math.round((toDay - fromDay) / 86_400_000)
}

/**
 * Bring a planned sprint window up to date.
 *
 * A window that has already fully passed is rolled forward in whole
 * `durationDays` intervals from its original start until it reaches the
 * interval containing `now`, keeping the original start and end times of day.
 * A window that still includes `now`, or lies in the future, is returned as is.
 */
export function alignSprintWindow(window: {
  start: Date
  end: Date
  durationDays: number
  now: Date
}): { start: Date; end: Date } {
  const { start, end, durationDays, now } = window
  const unchanged = { start: new Date(start), end: new Date(end) }

  if (!Number.isInteger(durationDays) || durationDays < 1) return unchanged
  if (end.getTime() >= now.getTime()) return unchanged

  const intervals = Math.floor(calendarDaysBetween(start, now) / durationDays)
  if (intervals < 0) return unchanged

  const alignedStart = new Date(start)
  alignedStart.setDate(alignedStart.getDate() + intervals * durationDays)

  const alignedEnd = new Date(alignedStart)
  alignedEnd.setDate(alignedEnd.getDate() + durationDays)
  alignedEnd.setHours(end.getHours(), end.getMinutes(), end.getSeconds(), end.getMilliseconds())

  return { start: alignedStart, end: alignedEnd }
}

function withTimeOfDay(date: Date, time: string): Date {
  const [hours, minutes] = time.split(':').map(Number)
  const result = new Date(date)
  result.setHours(hours || 0, minutes || 0, 0, 0)
  return result
}

function isMidnight(date: Date): boolean {
  return date.getHours() === 0 && date.getMinutes() === 0
}

/**
 * The start and end to offer when starting a sprint.
 *
 * Uses the sprint's planned dates (filling in project defaults for anything
 * missing), then brings them up to date with `alignSprintWindow` so a sprint
 * started long after it was planned defaults to the interval containing today.
 */
export function getSprintStartWindow(options: {
  startDate: Date | string | null | undefined
  endDate: Date | string | null | undefined
  durationDays: number
  /** HH:mm */
  defaultStartTime: string
  /** HH:mm */
  defaultEndTime: string
  now: Date
}): { start: Date; end: Date } {
  const { startDate, endDate, durationDays, defaultStartTime, defaultEndTime, now } = options

  let start = startDate ? new Date(startDate) : new Date(now)
  // A date stored at midnight has no meaningful time: apply the default
  if (startDate && isMidnight(start)) start = withTimeOfDay(start, defaultStartTime)

  let end: Date
  if (endDate) {
    end = new Date(endDate)
    if (isMidnight(end)) end = withTimeOfDay(end, defaultEndTime)
  } else {
    end = new Date(start)
    end.setDate(end.getDate() + durationDays)
    end = withTimeOfDay(end, defaultEndTime)
  }

  return alignSprintWindow({ start, end, durationDays, now })
}

/**
 * Check if a sprint is expired (past its end date).
 */
export function isSprintExpired(sprint: SprintSummary): boolean {
  if (!sprint.endDate) return false
  return new Date(sprint.endDate) < new Date()
}

/**
 * Check if a sprint is active.
 */
export function isSprintActive(sprint: SprintSummary): boolean {
  return sprint.status === 'active'
}

/**
 * The last day a sprint's burndown series covers (end of that day, local time).
 *
 * - Completed sprint: the day it was completed, whether that was before or
 *   after the planned end date (never before the start day).
 * - Active sprint: today, also when it is past its planned end date.
 * - Anything else (a sprint in planning, or a completed sprint with no
 *   completion date): the planned end date, but never later than today.
 *
 * @param sprint - Status and dates of the sprint; `startDate` must be set
 * @param now - Current time (injectable for tests)
 */
export function getBurndownSeriesEnd(
  sprint: { status: string; startDate: Date; endDate: Date | null; completedAt: Date | null },
  now: Date = new Date(),
): Date {
  const endOfDay = (date: Date) => {
    const end = new Date(date)
    end.setHours(23, 59, 59, 999)
    return end
  }
  const today = endOfDay(now)

  if (sprint.status === 'completed' && sprint.completedAt) {
    return new Date(
      Math.max(endOfDay(sprint.completedAt).getTime(), endOfDay(sprint.startDate).getTime()),
    )
  }
  if (sprint.status === 'active' || !sprint.endDate) return today

  return new Date(Math.min(endOfDay(sprint.endDate).getTime(), today.getTime()))
}

/**
 * The calendar date of `date` in local time, as `YYYY-MM-DD`.
 *
 * Not `toISOString().split('T')[0]`: that is the UTC date, which for local
 * midnight is the day before anywhere east of UTC.
 */
export function formatLocalDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/**
 * Axis label (`M/D`) for a burndown data point's `YYYY-MM-DD` date. Reads the
 * string itself, so the label is the same day in every time zone.
 */
export function formatBurndownAxisDate(value: string): string {
  const [, month, day] = value.split('-')
  return `${Number(month)}/${Number(day)}`
}

/**
 * The burndown guideline on one day: a straight line from the commitment on
 * the sprint's first day to zero on its planned last day, and zero after it.
 *
 * @param commitment - What the sprint started with (points or tickets)
 * @param dayIndex - 0 for the first day of the sprint
 * @param plannedDays - Calendar days from the start to the planned end, inclusive
 * @returns The ideal remaining amount, rounded to one decimal
 */
export function getBurndownIdeal(
  commitment: number,
  dayIndex: number,
  plannedDays: number,
): number {
  // A one-day sprint has no later day to slope down to
  const steps = Math.max(1, plannedDays - 1)
  const ideal = Math.max(0, commitment - (commitment * dayIndex) / steps)
  return Math.round(ideal * 10) / 10
}

/**
 * Calculate days remaining until sprint end.
 * Compares calendar dates (ignoring time) so that "ends today" = 0.
 * Returns negative number if sprint is past end date.
 */
export function getDaysRemaining(endDate: Date | null): number | null {
  if (!endDate) return null

  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const end = new Date(endDate)
  const endStart = new Date(end.getFullYear(), end.getMonth(), end.getDate())
  const diffMs = endStart.getTime() - todayStart.getTime()
  return Math.round(diffMs / (1000 * 60 * 60 * 24))
}

/**
 * Format days remaining as human-readable string.
 */
export function formatDaysRemaining(endDate: Date | null): string {
  const days = getDaysRemaining(endDate)

  if (days === null) return 'No end date'
  if (days < -1) return `Ended ${Math.abs(days)} days ago`
  if (days === -1) return 'Ended yesterday'
  if (days === 0) return 'Ends today'
  if (days === 1) return '1 day remaining'
  return `${days} days remaining`
}

/**
 * Calculate sprint progress percentage based on tickets.
 */
export function calculateSprintProgress(completedCount: number, totalCount: number): number {
  if (totalCount === 0) return 0
  return Math.round((completedCount / totalCount) * 100)
}

/**
 * Get sprint status badge color.
 */
export function getSprintStatusColor(status: string): string {
  switch (status) {
    case 'active':
      return 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200'
    case 'planning':
      return 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200'
    case 'completed':
      return 'bg-gray-100 text-gray-800 dark:bg-gray-800 dark:text-gray-200'
    default:
      return 'bg-gray-100 text-gray-800'
  }
}

/**
 * Get sprint status display label.
 */
export function getSprintStatusLabel(status: string): string {
  switch (status) {
    case 'active':
      return 'Active'
    case 'planning':
      return 'Planning'
    case 'completed':
      return 'Completed'
    default:
      return status
  }
}
