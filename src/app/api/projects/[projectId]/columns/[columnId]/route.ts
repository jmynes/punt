import { NextResponse } from 'next/server'
import { z } from 'zod'
import { handleApiError, notFoundError, validationError } from '@/lib/api-utils'
import { requireAuth, requirePermission, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { PERMISSIONS } from '@/lib/permissions'
import { TICKET_ALLOCATION_TRANSACTION_OPTIONS } from '@/lib/ticket-number'
import { sortByRank } from '@/lib/ticket-order'
import { placeTickets } from '@/lib/ticket-positions'

const updateColumnSchema = z.object({
  name: z.string().min(1).max(50).optional(),
  icon: z.string().max(50).nullable().optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, 'Invalid color format')
    .nullable()
    .optional(),
  order: z.number().int().min(0).optional(),
})

/**
 * PATCH /api/projects/[projectId]/columns/[columnId] - Update a column
 * Requires board.manage permission
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ projectId: string; columnId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, columnId } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check board.manage permission
    await requirePermission(user.id, projectId, PERMISSIONS.BOARD_MANAGE)

    const body = await request.json()
    const parsed = updateColumnSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    // Verify column exists and belongs to project
    const existingColumn = await db.column.findFirst({
      where: { id: columnId, projectId },
    })

    if (!existingColumn) {
      return notFoundError('Column')
    }

    const updateData: {
      name?: string
      icon?: string | null
      color?: string | null
      order?: number
    } = {}
    if (parsed.data.name !== undefined) {
      updateData.name = parsed.data.name
    }
    if (parsed.data.icon !== undefined) {
      updateData.icon = parsed.data.icon
    }
    if (parsed.data.color !== undefined) {
      updateData.color = parsed.data.color
    }
    if (parsed.data.order !== undefined) {
      updateData.order = parsed.data.order
    }

    const column = await db.column.update({
      where: { id: columnId },
      data: updateData,
      select: {
        id: true,
        name: true,
        icon: true,
        color: true,
        order: true,
        projectId: true,
      },
    })

    // Emit real-time event for other clients
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitColumnEvent({
      type: 'column.updated',
      projectId,
      columnId,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json(column)
  } catch (error) {
    return handleApiError(error, 'update column')
  }
}

/**
 * DELETE /api/projects/[projectId]/columns/[columnId] - Delete a column
 * Requires board.manage permission
 * Query params:
 *   - moveTicketsTo: column ID to move tickets to (required if column has tickets;
 *     without it the answer is a 400 with their number as `ticketCount`)
 * Answers with the ids of the tickets it moved (`movedTicketIds`).
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ projectId: string; columnId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, columnId } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check board.manage permission
    await requirePermission(user.id, projectId, PERMISSIONS.BOARD_MANAGE)

    // Get moveTicketsTo from query params
    const url = new URL(request.url)
    const moveTicketsTo = url.searchParams.get('moveTicketsTo')

    // Verify column exists and belongs to project
    const existingColumn = await db.column.findFirst({
      where: { id: columnId, projectId },
      include: { _count: { select: { tickets: true } } },
    })

    if (!existingColumn) {
      return notFoundError('Column')
    }

    // Check if column has tickets
    if (existingColumn._count.tickets > 0) {
      if (!moveTicketsTo) {
        return NextResponse.json(
          {
            error: `Column has ${existingColumn._count.tickets} ticket(s). Provide moveTicketsTo parameter.`,
            ticketCount: existingColumn._count.tickets,
          },
          { status: 400 },
        )
      }

      // Verify target column exists and belongs to project
      const targetColumn = await db.column.findFirst({
        where: { id: moveTicketsTo, projectId },
      })

      if (!targetColumn) {
        return NextResponse.json({ error: 'Target column not found' }, { status: 400 })
      }

      if (targetColumn.id === columnId) {
        return NextResponse.json(
          { error: 'Cannot move tickets to the same column' },
          { status: 400 },
        )
      }
    }

    // Get the count of columns to prevent deleting the last one
    const columnCount = await db.column.count({
      where: { projectId },
    })

    if (columnCount <= 1) {
      return NextResponse.json(
        { error: 'Cannot delete the last column in a project' },
        { status: 400 },
      )
    }

    // Use transaction to move tickets and delete column
    let movedTicketIds: string[] = []
    await db.$transaction(async (tx) => {
      // Move tickets if needed: to the bottom of the other column, in the
      // order they had here (positions come from the shared rule, under the
      // project lock, so they cannot tie with the tickets already there)
      if (moveTicketsTo) {
        const leaving = await tx.ticket.findMany({
          where: { columnId },
          select: { id: true, columnId: true, order: true, updatedAt: true, number: true },
        })
        movedTicketIds = sortByRank(leaving).map((ticket) => ticket.id)
        if (movedTicketIds.length > 0) {
          await placeTickets(tx, projectId, [
            { ticketIds: movedTicketIds, columnId: moveTicketsTo },
          ])
        }
      }

      await tx.column.delete({
        where: { id: columnId },
      })
    }, TICKET_ALLOCATION_TRANSACTION_OPTIONS)

    // Emit real-time event for other clients (tickets may have moved to another column)
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitColumnEvent({
      type: 'column.deleted',
      projectId,
      columnId,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json({ success: true, movedTicketIds })
  } catch (error) {
    return handleApiError(error, 'delete column')
  }
}
