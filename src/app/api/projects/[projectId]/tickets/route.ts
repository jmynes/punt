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
import { resolveResolutionColumnCoupling } from '@/lib/ticket-mutations-server'
import { TICKET_ALLOCATION_TRANSACTION_OPTIONS } from '@/lib/ticket-number'
import type { TicketPlacement } from '@/lib/ticket-order'
import { placeTickets } from '@/lib/ticket-positions'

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

const placementSchema = z.object({
  /** The tickets to place, in the order they should end up in */
  ticketIds: z.array(z.string()).min(1),
  /** The column they go to. Omitted: each ticket stays in its column */
  toColumnId: z.string().min(1).optional(),
  /** Index among the other tickets of the target column (0 is the top) */
  newOrder: z.number().int().min(0).optional(),
  /** A ticket of the project to land directly above */
  beforeTicketId: z.string().min(1).optional(),
  /** A ticket of the project to land directly below */
  afterTicketId: z.string().min(1).optional(),
})

const batchMoveTicketsSchema = z.union([
  placementSchema,
  z.object({ placements: z.array(placementSchema).min(1).max(500) }),
])

/**
 * PATCH /api/projects/[projectId]/tickets - Move or reorder several tickets
 * Requires project membership and ticket edit permission
 *
 * Body: `{ ticketIds, toColumnId?, newOrder? | beforeTicketId? | afterTicketId? }`,
 * or `{ placements: [...] }` with several of those, applied in order.
 *
 * The tickets land together, in the order of `ticketIds`, at the place named:
 * an index in the target column (`newOrder`), or directly above or below a
 * neighbour. With only a column they go to its bottom; without a column they
 * are reordered where they are. The server computes every position
 * (src/lib/ticket-positions.ts): the tickets they pass, and the column they
 * leave, are renumbered in the same transaction.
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

    const requested = 'placements' in parsed.data ? parsed.data.placements : [parsed.data]
    const placements: TicketPlacement[] = requested.map((item) => ({
      ticketIds: item.ticketIds,
      ...(item.toColumnId !== undefined && { columnId: item.toColumnId }),
      ...(item.newOrder !== undefined && { index: item.newOrder }),
      ...(item.beforeTicketId !== undefined && { beforeTicketId: item.beforeTicketId }),
      ...(item.afterTicketId !== undefined && { afterTicketId: item.afterTicketId }),
    }))
    // In request order, each ticket once
    const ticketIds = [...new Set(placements.flatMap((placement) => placement.ticketIds))]

    // Verify target columns belong to project
    const columns = await db.column.findMany({
      where: { projectId },
      select: { id: true, name: true },
    })
    const columnNames = new Map(columns.map((column) => [column.id, column.name]))
    if (placements.some((p) => p.columnId !== undefined && !columnNames.has(p.columnId))) {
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
        column: { select: { name: true, icon: true, color: true } },
      },
    })

    if (tickets.length !== ticketIds.length) {
      return badRequestError('One or more tickets not found or do not belong to project')
    }
    const originalTickets = new Map(tickets.map((ticket) => [ticket.id, ticket]))

    // Place the tickets and renumber the project in one transaction
    const updatedTickets = await db.$transaction(async (tx) => {
      const placed = await placeTickets(tx, projectId, placements)
      const finalColumn = new Map(placed.tickets.map((ticket) => [ticket.id, ticket.columnId]))

      for (const ticketId of ticketIds) {
        const ticket = originalTickets.get(ticketId)
        const toColumnId = finalColumn.get(ticketId)
        if (!ticket || toColumnId === undefined || toColumnId === ticket.columnId) continue

        // Resolve resolution/column auto-coupling (pre-resolved column name avoids per-ticket DB lookup)
        const coupling = await resolveResolutionColumnCoupling({
          targetColumnId: toColumnId,
          targetColumnName: columnNames.get(toColumnId),
          existingResolution: ticket.resolution,
          existingColumnName: ticket.column.name,
          projectId,
        })
        if (Object.keys(coupling).length > 0) {
          await tx.ticket.update({
            where: { id: ticketId },
            data: coupling,
            select: { id: true },
          })
        }
      }

      const moved = await tx.ticket.findMany({
        where: { id: { in: ticketIds } },
        select: TICKET_SELECT_FULL,
      })
      const byId = new Map(moved.map((ticket) => [ticket.id, ticket]))
      return ticketIds.flatMap((ticketId) => byId.get(ticketId) ?? [])
    }, TICKET_ALLOCATION_TRANSACTION_OPTIONS)

    // Log activity for each moved ticket
    // Create a groupId for all tickets moved together (for undo support)
    const batchGroupId = ticketIds.length > 1 ? createActivityGroupId() : null
    const activityGroups: Record<string, string> = {}

    for (const ticket of updatedTickets) {
      // Find the original ticket data to get the old column metadata
      const originalTicket = originalTickets.get(ticket.id)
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
