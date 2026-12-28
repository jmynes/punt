import { NextResponse } from 'next/server'
import { z } from 'zod'
import { badRequestError, handleApiError, validationError } from '@/lib/api-utils'
import { createActivityGroupId, logBatchChanges, logTicketCreated } from '@/lib/audit'
import {
  requireAuth,
  requireMembership,
  requirePermission,
  requireProjectByKey,
} from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { PERMISSIONS } from '@/lib/permissions'
import { TICKET_SELECT_FULL, transformTicket } from '@/lib/prisma-selects'
import {
  resolveResolutionColumnCoupling,
  validateColumnInProject,
  validateLabelsInProject,
  validateMemberships,
  validateParentForCreate,
  validateProjectMembership,
  validateSprintInProject,
  validateSprintNotCompletedUnresolved,
} from '@/lib/ticket-mutations-server'
import {
  allocateTicketNumberAndOrder,
  TICKET_ALLOCATION_TRANSACTION_OPTIONS,
} from '@/lib/ticket-number'
import { type IssueType, type Priority, RESOLUTIONS } from '@/types'

const createTicketSchema = z.object({
  title: z.string().min(1),
  description: z.string().nullable().optional(),
  type: z.enum(['epic', 'story', 'task', 'bug', 'subtask']).default('task'),
  priority: z.enum(['lowest', 'low', 'medium', 'high', 'highest', 'critical']).default('medium'),
  columnId: z.string().min(1),
  assigneeId: z.string().nullable().optional(),
  reporterId: z.string().nullable().optional(),
  sprintId: z.string().nullable().optional(),
  parentId: z.string().nullable().optional(),
  storyPoints: z.number().nullable().optional(),
  estimate: z.string().nullable().optional(),
  resolution: z.enum(RESOLUTIONS).nullable().optional(),
  // For undo/restore operations - preserve original resolved timestamp
  resolvedAt: z
    .string()
    .nullable()
    .optional()
    .transform((val) => (val ? new Date(val) : undefined)),
  startDate: z
    .string()
    .nullable()
    .optional()
    .transform((val) => (val ? new Date(val) : null)),
  dueDate: z
    .string()
    .nullable()
    .optional()
    .transform((val) => (val ? new Date(val) : null)),
  environment: z.string().nullable().optional(),
  affectedVersion: z.string().nullable().optional(),
  fixVersion: z.string().nullable().optional(),
  labelIds: z.array(z.string()).optional().default([]),
  watcherIds: z.array(z.string()).optional().default([]),
  // For undo/restore operations - preserve original creation timestamp
  createdAt: z
    .string()
    .nullable()
    .optional()
    .transform((val) => (val ? new Date(val) : undefined)),
})

/**
 * GET /api/projects/[projectId]/tickets - List all tickets for a project
 * Requires project membership
 *
 * Query parameters:
 * - hasAttachments: 'true' | 'false' - filter by whether ticket has attachments
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check project membership
    await requireMembership(user.id, projectId)

    // Parse query parameters
    const url = new URL(request.url)
    const hasAttachmentsParam = url.searchParams.get('hasAttachments')

    // Build where clause
    const where: { projectId: string; attachments?: { some?: object; none?: object } } = {
      projectId,
    }

    // Filter by attachment presence
    if (hasAttachmentsParam === 'true') {
      where.attachments = { some: {} }
    } else if (hasAttachmentsParam === 'false') {
      where.attachments = { none: {} }
    }

    const tickets = await db.ticket.findMany({
      where,
      select: TICKET_SELECT_FULL,
      orderBy: [{ columnId: 'asc' }, { order: 'asc' }],
    })

    return NextResponse.json(tickets.map(transformTicket))
  } catch (error) {
    return handleApiError(error, 'fetch tickets')
  }
}

/**
 * POST /api/projects/[projectId]/tickets - Create a new ticket
 * Requires project membership
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check ticket creation permission
    await requirePermission(user.id, projectId, PERMISSIONS.TICKETS_CREATE)

    const body = await request.json()
    const parsed = createTicketSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    const { labelIds, watcherIds, reporterId, ...ticketData } = parsed.data

    // Determine creatorId: use reporterId if provided, otherwise default to authenticated user
    const creatorId = reporterId ?? user.id

    // Verify column belongs to project
    const column = await validateColumnInProject(ticketData.columnId, projectId)
    if (!column) {
      return badRequestError('Column not found or does not belong to project')
    }

    // Validate reporterId is a project member (if provided)
    if (reporterId) {
      const membership = await validateProjectMembership(reporterId, projectId)
      if (!membership) {
        return badRequestError('Reporter must be a project member')
      }
    }

    // Validate parentId: prevent subtasks from having subtasks (max 1 level deep)
    if (ticketData.parentId) {
      const parentError = await validateParentForCreate(ticketData.parentId, projectId)
      if (parentError) {
        return badRequestError(parentError)
      }
    }

    // Validate assigneeId is a project member (if provided)
    if (ticketData.assigneeId) {
      const membership = await validateProjectMembership(ticketData.assigneeId, projectId)
      if (!membership) {
        return badRequestError('Assignee must be a project member')
      }
    }

    // Validate all watcherIds are project members (if provided)
    if (watcherIds.length > 0) {
      const invalidWatchers = await validateMemberships(watcherIds, projectId)
      if (invalidWatchers.length > 0) {
        return badRequestError('All watchers must be project members')
      }
    }

    // Validate all labelIds belong to this project (if provided)
    if (labelIds.length > 0) {
      const invalidLabels = await validateLabelsInProject(labelIds, projectId)
      if (invalidLabels.length > 0) {
        return badRequestError('Label not found or does not belong to project')
      }
    }

    // Validate sprintId belongs to this project (if provided)
    if (ticketData.sprintId) {
      const sprint = await validateSprintInProject(ticketData.sprintId, projectId)
      if (!sprint) {
        return badRequestError('Sprint not found or does not belong to project')
      }
    }

    // Validate: prevent assigning unresolved tickets to completed sprints
    if (ticketData.sprintId) {
      const sprintError = await validateSprintNotCompletedUnresolved(
        ticketData.sprintId,
        projectId,
        ticketData.resolution ?? null,
      )
      if (sprintError) {
        return badRequestError(sprintError)
      }
    }

    // Create ticket with atomic ticket number generation
    const ticket = await db.$transaction(async (tx) => {
      // Look up agent info for snapshot fields if this is an MCP request
      let agentSnapshot: { name: string; ownerName: string } | null = null
      if (user.agentId) {
        const agent = await tx.agent.findUnique({
          where: { id: user.agentId },
          select: { name: true, owner: { select: { name: true } } },
        })
        if (agent) {
          agentSnapshot = {
            name: agent.name,
            ownerName: agent.owner.name ?? 'Unknown',
          }
        }
      }

      // Next number in the project and next position in the column. This locks
      // the project so tickets created at the same moment do not get the same
      // ones; it runs right before the insert to keep the lock short.
      const { number: nextNumber, order: nextOrder } = await allocateTicketNumberAndOrder(
        tx,
        projectId,
        ticketData.columnId,
      )

      // Create the ticket
      const newTicket = await tx.ticket.create({
        data: {
          ...ticketData,
          number: nextNumber,
          order: nextOrder,
          projectId,
          creatorId,
          // Attribute to agent if this is an MCP request
          createdByAgentId: user.agentId ?? null,
          // Snapshot fields for historical record (persists even if agent is revoked)
          createdByAgentIdSnapshot: user.agentId ?? null, // Original agent ID, never cleared
          createdByAgentName: agentSnapshot?.name ?? null,
          createdByAgentOwnerName: agentSnapshot?.ownerName ?? null,
          type: ticketData.type as IssueType,
          priority: ticketData.priority as Priority,
          // Set resolvedAt: use provided value (for restore), or current time if resolution exists
          resolvedAt: ticketData.resolvedAt ?? (ticketData.resolution ? new Date() : undefined),
          labels: labelIds.length > 0 ? { connect: labelIds.map((id) => ({ id })) } : undefined,
          watchers:
            watcherIds.length > 0
              ? {
                  create: watcherIds.map((userId) => ({ userId })),
                }
              : undefined,
        },
        select: TICKET_SELECT_FULL,
      })

      // Create sprint history entry if ticket is assigned to a sprint
      if (newTicket.sprintId) {
        await tx.ticketSprintHistory.create({
          data: {
            ticketId: newTicket.id,
            sprintId: newTicket.sprintId,
            entryType: 'added',
          },
        })
      }

      return newTicket
    }, TICKET_ALLOCATION_TRANSACTION_OPTIONS)

    // Log ticket creation in audit trail
    const activityId = await logTicketCreated(ticket.id, user.id, user)

    // Emit real-time event for other clients
    // Include tabId from header so the originating tab can skip the event
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitTicketEvent({
      type: 'ticket.created',
      projectId,
      ticketId: ticket.id,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json(
      {
        ...transformTicket(ticket),
        _activity: {
          activityIds: activityId ? [activityId] : [],
          groupId: null,
        },
      },
      { status: 201 },
    )
  } catch (error) {
    return handleApiError(error, 'create ticket')
  }
}

const batchMoveTicketsSchema = z.object({
  ticketIds: z.array(z.string()).min(1),
  toColumnId: z.string().min(1),
  newOrder: z.number().int().min(0),
})

/**
 * PATCH /api/projects/[projectId]/tickets - Batch move tickets to a column
 * Requires project membership and ticket edit permission
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check ticket manage permission
    await requirePermission(user.id, projectId, PERMISSIONS.TICKETS_MANAGE_ANY)

    const body = await request.json()
    const parsed = batchMoveTicketsSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    const { ticketIds, toColumnId, newOrder } = parsed.data

    // Verify target column belongs to project
    const targetColumn = await validateColumnInProject(toColumnId, projectId)
    if (!targetColumn) {
      return badRequestError('Target column not found or does not belong to project')
    }

    // Verify all tickets exist and belong to project
    // Include column metadata for activity logging
    const tickets = await db.ticket.findMany({
      where: { id: { in: ticketIds }, projectId },
      select: {
        id: true,
        columnId: true,
        resolution: true,
        order: true,
        column: { select: { name: true, icon: true, color: true } },
      },
      orderBy: { order: 'asc' },
    })

    if (tickets.length !== ticketIds.length) {
      return badRequestError('One or more tickets not found or do not belong to project')
    }

    // Update all tickets in a transaction
    const updatedTickets = await db.$transaction(async (tx) => {
      const results = []
      let currentOrder = newOrder

      // Process tickets in the order they were provided (preserves selection order)
      for (const ticketId of ticketIds) {
        const ticket = tickets.find((t) => t.id === ticketId)
        if (!ticket) continue

        // Resolve resolution/column auto-coupling (pre-resolved column name avoids per-ticket DB lookup)
        const coupling = await resolveResolutionColumnCoupling({
          targetColumnId: toColumnId,
          targetColumnName: targetColumn.name,
          existingResolution: ticket.resolution,
          existingColumnName: ticket.column.name,
          projectId,
        })

        // Build update data
        const updateData: Record<string, unknown> = {
          columnId: toColumnId,
          order: currentOrder,
          ...coupling,
        }

        const updated = await tx.ticket.update({
          where: { id: ticketId },
          data: updateData,
          select: TICKET_SELECT_FULL,
        })

        results.push(updated)
        currentOrder++
      }

      // Reorder other tickets in the target column to make room
      // Get all tickets in target column that are NOT in the moved set
      const otherTicketsInTarget = await tx.ticket.findMany({
        where: {
          columnId: toColumnId,
          projectId,
          id: { notIn: ticketIds },
        },
        orderBy: { order: 'asc' },
        select: { id: true, order: true },
      })

      // Reindex tickets that come after the insertion point
      let reorderIdx = 0
      for (const t of otherTicketsInTarget) {
        const newIdx = reorderIdx >= newOrder ? reorderIdx + ticketIds.length : reorderIdx
        if (t.order !== newIdx) {
          await tx.ticket.update({
            where: { id: t.id },
            data: { order: newIdx },
          })
        }
        reorderIdx++
      }

      return results
    })

    // Log activity for each moved ticket
    // Create a groupId for all tickets moved together (for undo support)
    const batchGroupId = ticketIds.length > 1 ? createActivityGroupId() : null
    const activityGroups: Record<string, string> = {}

    for (const ticket of updatedTickets) {
      // Find the original ticket data to get the old column metadata
      const originalTicket = tickets.find((t) => t.id === ticket.id)
      if (!originalTicket || originalTicket.columnId === ticket.columnId) continue

      // Store column metadata as JSON for rendering icons in activity timeline
      const oldColumnMeta = originalTicket.column
        ? JSON.stringify({
            name: originalTicket.column.name,
            icon: originalTicket.column.icon,
            color: originalTicket.column.color,
          })
        : 'Unknown'
      const newColumnMeta = ticket.column
        ? JSON.stringify({
            name: ticket.column.name,
            icon: ticket.column.icon,
            color: ticket.column.color,
          })
        : 'Unknown'

      // Log the move activity for this ticket
      const ticketGroupId = batchGroupId ?? createActivityGroupId()
      await logBatchChanges(
        ticket.id,
        user.id,
        [{ field: 'status', oldValue: oldColumnMeta, newValue: newColumnMeta }],
        ticketGroupId,
        user,
      )

      activityGroups[ticket.id] = ticketGroupId
    }

    // Emit real-time events for each moved ticket
    const tabId = request.headers.get('X-Tab-Id') || undefined
    for (const ticket of updatedTickets) {
      projectEvents.emitTicketEvent({
        type: 'ticket.moved',
        projectId,
        ticketId: ticket.id,
        userId: user.id,
        tabId,
        timestamp: Date.now(),
      })
    }

    return NextResponse.json({
      tickets: updatedTickets.map(transformTicket),
      _activity: {
        groups: activityGroups,
        batchGroupId,
      },
    })
  } catch (error) {
    return handleApiError(error, 'batch move tickets')
  }
}
