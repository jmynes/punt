/**
 * Audit trail logger for ticket changes.
 * Records all ticket modifications to the TicketActivity table for
 * historical tracking and display in the ticket activity timeline.
 */

import { db } from '@/lib/db'
import { loggableError } from '@/lib/loggable-error'

/** A single field change to log. */
export interface FieldChange {
  field: string
  oldValue: unknown
  newValue: unknown
}

/**
 * The agent that performed an action, when the request was authenticated with an
 * agent's MCP API key. Structurally compatible with `AuthenticatedUser`, so routes
 * can pass the result of `requireAuth()` directly.
 */
export interface AgentContext {
  agentId?: string | null
  agentName?: string | null
}

/** Columns that record the acting agent (null for actions taken in the web UI). */
export function agentColumns(agent?: AgentContext | null): {
  agentId: string | null
  agentName: string | null
} {
  const agentId = agent?.agentId ?? null
  return { agentId, agentName: agentId ? (agent?.agentName ?? null) : null }
}

/** Result from logging activity entries. */
export interface ActivityLogResult {
  activityIds: string[]
  groupId: string | null
}

/**
 * Stringify a value for storage in the audit trail.
 * Handles dates, arrays, objects, nulls, and primitives.
 */
function stringifyValue(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

/**
 * Generate a unique group ID for batching related changes.
 */
function generateGroupId(): string {
  return `grp_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
}

/**
 * Create a group ID for pre-generation before logging.
 * Useful when you need the groupId before the async logging completes.
 */
export function createActivityGroupId(): string {
  return generateGroupId()
}

/**
 * Log a single ticket activity entry.
 * @returns The created activity entry ID, or null if logging failed.
 */
export async function logTicketActivity(
  ticketId: string,
  userId: string | null,
  action: string,
  options?: {
    field?: string
    oldValue?: unknown
    newValue?: unknown
    groupId?: string
    agent?: AgentContext | null
  },
): Promise<string | null> {
  try {
    const entry = await db.ticketActivity.create({
      data: {
        ticketId,
        userId,
        action,
        field: options?.field ?? null,
        oldValue: stringifyValue(options?.oldValue),
        newValue: stringifyValue(options?.newValue),
        groupId: options?.groupId ?? null,
        ...agentColumns(options?.agent),
      },
      select: { id: true },
    })
    return entry.id
  } catch (error) {
    // Log but don't throw - audit logging should never block the main operation
    console.error('Failed to log ticket activity:', loggableError(error))
    return null
  }
}

/**
 * Log ticket creation.
 * @returns The created activity entry ID, or null if logging failed.
 */
export async function logTicketCreated(
  ticketId: string,
  userId: string,
  agent?: AgentContext | null,
): Promise<string | null> {
  return logTicketActivity(ticketId, userId, 'created', { agent })
}

/**
 * Log a single field change on a ticket.
 * @returns The created activity entry ID, or null if logging failed.
 */
export async function logTicketFieldChange(
  ticketId: string,
  userId: string | null,
  field: string,
  oldValue: unknown,
  newValue: unknown,
  agent?: AgentContext | null,
): Promise<string | null> {
  const action = getActionForField(field)
  return logTicketActivity(ticketId, userId, action, { field, oldValue, newValue, agent })
}

/**
 * Log multiple field changes as a batch with a shared group ID.
 * Used when a single API call modifies multiple fields (e.g., drag-move changes column + order).
 *
 * @param ticketId - The ticket being modified
 * @param userId - The user making the change (null: none, e.g. a webhook)
 * @param changes - Array of field changes to log
 * @param preGeneratedGroupId - Optional pre-generated group ID (useful when you need the ID before logging completes)
 * @param agent - The acting agent, when the request came through an agent's API key
 * @returns Activity log result with IDs for undo support
 */
export async function logBatchChanges(
  ticketId: string,
  userId: string | null,
  changes: FieldChange[],
  preGeneratedGroupId?: string,
  agent?: AgentContext | null,
): Promise<ActivityLogResult> {
  // Filter out irrelevant changes (like order changes during moves)
  const significantChanges = changes.filter((c) => !isInternalField(c.field))

  if (significantChanges.length === 0) {
    return { activityIds: [], groupId: null }
  }

  // If there's only one change, no need for a group ID
  if (significantChanges.length === 1) {
    const change = significantChanges[0]
    const activityId = await logTicketFieldChange(
      ticketId,
      userId,
      change.field,
      change.oldValue,
      change.newValue,
      agent,
    )
    return {
      activityIds: activityId ? [activityId] : [],
      groupId: null,
    }
  }

  // Use pre-generated groupId or create new one
  const groupId = preGeneratedGroupId ?? generateGroupId()

  try {
    // Use createMany for efficiency - deletion will use groupId
    await db.ticketActivity.createMany({
      data: significantChanges.map((change) => ({
        ticketId,
        userId,
        action: getActionForField(change.field),
        field: change.field,
        oldValue: stringifyValue(change.oldValue),
        newValue: stringifyValue(change.newValue),
        groupId,
        ...agentColumns(agent),
      })),
    })
    // Note: createMany doesn't return IDs, but we can delete by groupId
    return { activityIds: [], groupId }
  } catch (error) {
    console.error('Failed to log batch ticket activities:', loggableError(error))
    return { activityIds: [], groupId: null }
  }
}

/**
 * Log ticket deletion.
 * @returns The created activity entry ID, or null if logging failed.
 */
export async function logTicketDeleted(
  ticketId: string,
  userId: string,
  agent?: AgentContext | null,
): Promise<string | null> {
  return logTicketActivity(ticketId, userId, 'deleted', { agent })
}

/**
 * Determine the action name based on the field that changed.
 */
function getActionForField(field: string): string {
  switch (field) {
    case 'columnId':
    case 'status':
      return 'moved'
    case 'assigneeId':
    case 'assignee':
      return 'assigned'
    case 'sprintId':
    case 'sprint':
      return 'sprint_changed'
    case 'labels':
      return 'labeled'
    case 'resolution':
      return 'resolution_changed'
    case 'priority':
      return 'priority_changed'
    case 'type':
      return 'type_changed'
    case 'parentId':
      return 'parent_changed'
    default:
      return 'updated'
  }
}

/**
 * Fields that are internal/uninteresting and should not generate activity entries.
 * `resolvedAt` is excluded because it is always auto-coupled with `resolution`
 * and showing both is redundant.
 */
function isInternalField(field: string): boolean {
  return field === 'order' || field === 'updatedAt' || field === 'resolvedAt'
}

/**
 * Compute the differences between old and new ticket data.
 * Returns an array of FieldChange objects for fields that actually changed.
 */
export function computeTicketChanges(
  existingTicket: Record<string, unknown>,
  updateData: Record<string, unknown>,
): FieldChange[] {
  const changes: FieldChange[] = []

  for (const [field, newValue] of Object.entries(updateData)) {
    if (newValue === undefined) continue

    const oldValue = existingTicket[field]

    // Compare values, handling date objects and nulls
    if (!valuesAreEqual(oldValue, newValue)) {
      changes.push({ field, oldValue: oldValue ?? null, newValue })
    }
  }

  return changes
}

/**
 * Compare two values for equality, handling dates, objects, and primitives.
 */
function valuesAreEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null && b === null) return true
  if (a === undefined && b === undefined) return true
  if (a === null || b === null) return false
  if (a === undefined || b === undefined) return false

  // Handle Date comparison
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime()
  }
  if (a instanceof Date) {
    return a.toISOString() === String(b)
  }
  if (b instanceof Date) {
    return String(a) === b.toISOString()
  }

  // Handle array/object comparison
  if (typeof a === 'object' && typeof b === 'object') {
    return JSON.stringify(a) === JSON.stringify(b)
  }

  return String(a) === String(b)
}
