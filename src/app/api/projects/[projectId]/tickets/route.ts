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
import { createTicketSchema, insertTickets, validateTicketCreate } from '@/lib/ticket-create'
import {
  resolveResolutionColumnCoupling,
  validateColumnInProject,
} from '@/lib/ticket-mutations-server'
import { TICKET_ALLOCATION_TRANSACTION_OPTIONS } from '@/lib/ticket-number'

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

    // Column, reporter, parent, assignee, watchers, labels and sprint must fit the project
    const invalid = await validateTicketCreate(parsed.data, projectId)
    if (invalid) {
      return badRequestError(invalid)
    }

    // Create the ticket with the next number in the project
    const ticket = await db.$transaction(async (tx) => {
      const [newTicket] = await insertTickets(tx, user, projectId, [parsed.data])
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
