import { NextResponse } from 'next/server'
import { z } from 'zod'
import {
  activityFieldName,
  issueActivityUndoToken,
  MAX_ACTIVITY_UNDO_TOKENS,
  takeBackActivity,
  verifyActivityUndoTokens,
} from '@/lib/activity-undo'
import { badRequestError, handleApiError, validationError } from '@/lib/api-utils'
import { createActivityGroupId, logBatchChanges } from '@/lib/audit'
import {
  requireAuth,
  requireMembership,
  requirePermission,
  requireProjectByKey,
  requireTicketPermission,
} from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { withDeletedCreators } from '@/lib/deleted-users'
import { projectEvents } from '@/lib/events'
import { PERMISSIONS } from '@/lib/permissions'
import { TICKET_SELECT_FULL, transformTicket } from '@/lib/prisma-selects'
import { createTicket, createTicketWithFilesSchema } from '@/lib/ticket-create'
import {
  resolveResolutionColumnCoupling,
  trackSprintChange,
  validateSprintInProject,
  validateSprintNotCompletedUnresolved,
} from '@/lib/ticket-mutations-server'
import { lockProject, TICKET_ALLOCATION_TRANSACTION_OPTIONS } from '@/lib/ticket-number'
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

    return NextResponse.json(await withDeletedCreators(tickets.map(transformTicket)))
  } catch (error) {
    return handleApiError(error, 'fetch tickets')
  }
}

/**
 * POST /api/projects/[projectId]/tickets - Create a new ticket
 * Requires project membership
 *
 * `attachments: [{ filename }]` names files that POST /api/upload stored (the
 * create dialog uploads them while it is open). They are attached in the
 * transaction that creates the ticket: all of them, or no ticket (400).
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
    const parsed = createTicketWithFilesSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    // Validate against the project, insert, log the activity entry and tell
    // the other clients: one function, shared with the chat tool. The tab id
    // lets the originating tab skip the event.
    const tabId = request.headers.get('X-Tab-Id') || undefined
    const created = await createTicket(user, projectId, parsed.data, { tabId })
    if ('invalid' in created) {
      return badRequestError(created.invalid)
    }
    const { ticket, activityId } = created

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
  ticketIds: z.array(z.string()).min(1),
  /** The column they go to. Omitted: each ticket stays in its column */
  toColumnId: z.string().min(1).optional(),
  /** Index among the other tickets of the target column (0 is the top) */
  newOrder: z.number().int().min(0).optional(),
  /** A ticket of the project to land directly above */
  beforeTicketId: z.string().min(1).optional(),
  /** A ticket of the project to land directly below */
  afterTicketId: z.string().min(1).optional(),
  /** The sprint they go to (null: the backlog). Omitted: each stays in its sprint */
  sprintId: z.string().min(1).nullable().optional(),
})

/**
 * Undo: the activity tokens of the changes this request reverts. Their
 * history entries are deleted if, and only if, the request does revert them
 * (src/lib/activity-undo.ts).
 */
const undoTokens = {
  activityUndoTokens: z.array(z.string().min(1)).max(MAX_ACTIVITY_UNDO_TOKENS).optional(),
}

const batchMoveTicketsSchema = z.union([
  placementSchema.extend(undoTokens),
  z.object({ placements: z.array(placementSchema).min(1).max(500), ...undoTokens }),
])

/**
 * PATCH /api/projects/[projectId]/tickets - Move or reorder several tickets,
 * and/or send them to another sprint
 * Requires permission to edit every ticket named (any ticket, or the user's own)
 *
 * Body: `{ ticketIds, toColumnId?, newOrder? | beforeTicketId? | afterTicketId?, sprintId? }`,
 * or `{ placements: [...] }` with several of those, applied in order.
 *
 * The tickets land together, in the order of `ticketIds`, at the place named:
 * an index in the target column (`newOrder`), or directly above or below a
 * neighbour. With only a column they go to its bottom; without a column they
 * are reordered where they are. The server computes every position
 * (src/lib/ticket-positions.ts): the tickets they pass, and the column they
 * leave, are renumbered in the same transaction.
 *
 * `sprintId` sends the tickets of that placement to a sprint (null: the
 * backlog), in the same transaction as their rank: a row dragged to another
 * section of the sprint/backlog table changes sprint and rank together or not
 * at all. The sprint history and the activity entries are the ones a PATCH of
 * each ticket would have written. A placement with a sprint and no position
 * changes the sprint only.
 *
 * The answer's `_activity.undoTokens` holds, per ticket that got history
 * entries, the token that takes them back when the change is reverted.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    await requireMembership(user.id, projectId)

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
    // Where each ticket ends up: the last placement that names a column, or a
    // sprint, for it
    const targetColumn = new Map<string, string>()
    const targetSprint = new Map<string, string | null>()
    for (const item of requested) {
      for (const ticketId of item.ticketIds) {
        if (item.toColumnId !== undefined) targetColumn.set(ticketId, item.toColumnId)
        if (item.sprintId !== undefined) targetSprint.set(ticketId, item.sprintId)
      }
    }

    // Verify all tickets exist and belong to project
    // Include column metadata for activity logging
    const tickets = await db.ticket.findMany({
      where: { id: { in: ticketIds }, projectId },
      select: {
        id: true,
        creatorId: true,
        columnId: true,
        resolution: true,
        sprintId: true,
        column: { select: { name: true, icon: true, color: true } },
        sprint: { select: { name: true } },
      },
    })

    // The right to edit the tickets, as a ticket's own PATCH asks for it: any
    // ticket, or (when every ticket named is the user's own) one's own.
    // Checked before anything about the tickets is said.
    const somebodyElses = tickets.find((ticket) => ticket.creatorId !== user.id)
    await requireTicketPermission(
      user.id,
      projectId,
      somebodyElses ? somebodyElses.creatorId : user.id,
      'edit',
    )

    // Verify target columns belong to project
    const columns = await db.column.findMany({
      where: { projectId },
      select: { id: true, name: true },
    })
    const columnNames = new Map(columns.map((column) => [column.id, column.name]))
    if (placements.some((p) => p.columnId !== undefined && !columnNames.has(p.columnId))) {
      return badRequestError('Target column not found or does not belong to project')
    }
    if (tickets.length !== ticketIds.length) {
      return badRequestError('One or more tickets not found or do not belong to project')
    }
    const originalTickets = new Map(tickets.map((ticket) => [ticket.id, ticket]))

    // Refused here, before anything is written, when one is not this user's
    const activityTokens = verifyActivityUndoTokens(parsed.data.activityUndoTokens, {
      projectId,
      userId: user.id,
    })

    // Verify target sprints belong to project
    for (const sprintId of new Set(targetSprint.values())) {
      if (sprintId !== null && !(await validateSprintInProject(sprintId, projectId))) {
        return badRequestError('Sprint not found or does not belong to project')
      }
    }

    // What the request does to each ticket besides its rank: the column it
    // goes to with the resolution coupled to it, and its sprint
    const fieldWrites = new Map<string, Record<string, unknown>>()
    for (const ticket of tickets) {
      const writes: Record<string, unknown> = {}
      const toColumnId = targetColumn.get(ticket.id)
      if (toColumnId !== undefined && toColumnId !== ticket.columnId) {
        writes.columnId = toColumnId
        // Resolve resolution/column auto-coupling (pre-resolved column name avoids per-ticket DB lookup)
        Object.assign(
          writes,
          await resolveResolutionColumnCoupling({
            targetColumnId: toColumnId,
            targetColumnName: columnNames.get(toColumnId),
            existingResolution: ticket.resolution,
            existingColumnName: ticket.column.name,
            projectId,
          }),
        )
      }
      const toSprintId = targetSprint.get(ticket.id)
      if (toSprintId !== undefined && toSprintId !== ticket.sprintId) {
        writes.sprintId = toSprintId
        if (toSprintId !== null) {
          const resolution =
            writes.resolution !== undefined
              ? (writes.resolution as string | null)
              : ticket.resolution
          const sprintError = await validateSprintNotCompletedUnresolved(
            toSprintId,
            projectId,
            resolution,
          )
          if (sprintError) return badRequestError(sprintError)
        }
      }
      fieldWrites.set(ticket.id, writes)
    }

    // Place the tickets, renumber the project and change the sprints in one
    // transaction: all of the request or none of it
    let takenBack = new Map<string, Set<string>>()
    const updatedTickets = await db.$transaction(async (tx) => {
      // The project's lock first, as every writer of its tickets takes it
      await lockProject(tx, projectId)
      takenBack = await takeBackActivity(tx, activityTokens, fieldWrites)

      await placeTickets(tx, projectId, placements)

      for (const ticketId of ticketIds) {
        const ticket = originalTickets.get(ticketId)
        // The column is the placement's to write
        const { columnId: _placed, ...fields } = fieldWrites.get(ticketId) ?? {}
        if (!ticket || Object.keys(fields).length === 0) continue

        if ('sprintId' in fields) {
          // Sprint history: the same rows a PATCH of the ticket writes
          await trackSprintChange(ticketId, ticket.sprintId, fields.sprintId as string | null, tx)
        }
        await tx.ticket.update({ where: { id: ticketId }, data: fields, select: { id: true } })
      }

      const moved = await tx.ticket.findMany({
        where: { id: { in: ticketIds } },
        select: TICKET_SELECT_FULL,
      })
      const byId = new Map(moved.map((ticket) => [ticket.id, ticket]))
      return ticketIds.flatMap((ticketId) => byId.get(ticketId) ?? [])
    }, TICKET_ALLOCATION_TRANSACTION_OPTIONS)

    // Log activity for each ticket whose status, resolution or sprint changed
    // Create a groupId for all tickets moved together (for undo support)
    const batchGroupId = ticketIds.length > 1 ? createActivityGroupId() : null
    const activityGroups: Record<string, string> = {}
    const activityUndoTokens: Array<{ ticketId: string; undoToken: string }> = []
    const columnMeta = (column: { name: string; icon: string | null; color: string | null }) =>
      JSON.stringify({ name: column.name, icon: column.icon, color: column.color })

    for (const ticket of updatedTickets) {
      const originalTicket = originalTickets.get(ticket.id)
      if (!originalTicket) continue
      const undone = takenBack.get(ticket.id)

      // What changed, by the ticket's fields (for the undo token) and as the
      // history shows it
      const changes: Array<{ field: string; oldValue: unknown; newValue: unknown }> = []
      const shown: Array<{ field: string; oldValue: unknown; newValue: unknown }> = []
      const record = (field: string, from: unknown, to: unknown, display = { from, to }) => {
        if (undone?.has(field)) return
        changes.push({ field, oldValue: from, newValue: to })
        shown.push({
          field: activityFieldName(field),
          oldValue: display.from,
          newValue: display.to,
        })
      }
      if (originalTicket.columnId !== ticket.columnId) {
        // Store column metadata as JSON for rendering icons in activity timeline
        record('columnId', originalTicket.columnId, ticket.columnId, {
          from: originalTicket.column ? columnMeta(originalTicket.column) : 'Unknown',
          to: ticket.column ? columnMeta(ticket.column) : 'Unknown',
        })
      }
      if ((originalTicket.resolution ?? null) !== (ticket.resolution ?? null)) {
        record('resolution', originalTicket.resolution, ticket.resolution)
      }
      if ((originalTicket.sprintId ?? null) !== (ticket.sprintId ?? null)) {
        record('sprintId', originalTicket.sprintId, ticket.sprintId, {
          from: originalTicket.sprint?.name ?? originalTicket.sprintId,
          to: ticket.sprint?.name ?? ticket.sprintId,
        })
      }
      if (shown.length === 0) continue

      const ticketGroupId = batchGroupId ?? createActivityGroupId()
      const logged = await logBatchChanges(ticket.id, user.id, shown, ticketGroupId, user)
      activityGroups[ticket.id] = ticketGroupId

      const undoToken = issueActivityUndoToken({
        projectId,
        userId: user.id,
        ticketId: ticket.id,
        activityIds: logged.activityIds,
        groupId: logged.groupId,
        changes,
      })
      if (undoToken) activityUndoTokens.push({ ticketId: ticket.id, undoToken })
    }

    // Emit real-time events for each ticket
    const tabId = request.headers.get('X-Tab-Id') || undefined
    for (const ticket of updatedTickets) {
      const original = originalTickets.get(ticket.id)
      const sprintOnly =
        original !== undefined &&
        original.columnId === ticket.columnId &&
        (original.sprintId ?? null) !== (ticket.sprintId ?? null)
      projectEvents.emitTicketEvent({
        type: sprintOnly ? 'ticket.sprint_changed' : 'ticket.moved',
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
        // Per ticket: lets this user take its entries back by reverting the
        // change (sent as `activityUndoTokens` with the request that undoes it)
        undoTokens: activityUndoTokens,
      },
    })
  } catch (error) {
    return handleApiError(error, 'batch move tickets')
  }
}
