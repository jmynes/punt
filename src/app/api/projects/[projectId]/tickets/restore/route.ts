import { NextResponse } from 'next/server'
import { z } from 'zod'
import { badRequestError, handleApiError, validationError } from '@/lib/api-utils'
import { requireAuth, requireMembership, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { TICKET_SELECT_FULL, transformTicket } from '@/lib/prisma-selects'
import { MAX_TICKETS_PER_BATCH } from '@/lib/ticket-create'
import { TicketRestoreConflictError, ticketAllocationTransactionOptions } from '@/lib/ticket-number'
import { restoreTicketSnapshots, type TicketSnapshot } from '@/lib/ticket-snapshot'
import { redeemUndoToken } from '@/lib/undo-token'

const restoreTicketsSchema = z.object({
  undoTokens: z.array(z.string().min(1)).min(1).max(MAX_TICKETS_PER_BATCH),
})

/**
 * POST /api/projects/[projectId]/tickets/restore - Undo the deletion of tickets
 *
 * Body: `{ undoTokens }`, the tokens DELETE /tickets/[ticketId] answered with.
 * Nothing else is accepted: what is restored comes from the tokens, which the
 * server signed when it deleted the tickets, never from the request.
 *
 * Requires project membership, and every token must have been issued to the
 * user making the request: only the user who deleted a ticket can undo that.
 *
 * Each ticket comes back as it was (same id, number, timestamps, authors) with
 * its comments, attachments, links, watchers, labels, sprint history and
 * activity, and its subtasks are attached again. All of the tickets are
 * restored, or none.
 *
 * Answers `{ tickets, notes }` with the tickets in request order. Something a
 * ticket referred to that was deleted in the meantime (a label, its sprint) is
 * left out rather than failing the restore; `notes` says what was left out.
 *
 * Errors: 400 not a valid token, 403 issued to another user or project,
 * 410 expired, 409 the ticket's number or id is in use (already restored).
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    await requireMembership(user.id, projectId)

    const parsed = restoreTicketsSchema.safeParse(await request.json())
    if (!parsed.success) {
      return validationError(parsed)
    }

    const snapshots = parsed.data.undoTokens.map((token) =>
      redeemUndoToken<TicketSnapshot>(token, { kind: 'ticket', projectId, userId: user.id }),
    )
    const ids = new Set(snapshots.map((s) => s.ticket.id))
    if (ids.size !== snapshots.length) {
      return badRequestError('The same ticket cannot be restored twice in one request')
    }

    let result: Awaited<ReturnType<typeof restoreTicketSnapshots>>
    try {
      result = await db.$transaction(
        (tx) => restoreTicketSnapshots(tx, projectId, snapshots),
        ticketAllocationTransactionOptions(snapshots.length),
      )
    } catch (error) {
      if (error instanceof TicketRestoreConflictError) {
        return NextResponse.json({ error: error.message }, { status: 409 })
      }
      throw error
    }

    const restored = await db.ticket.findMany({
      where: { id: { in: result.ticketIds } },
      select: TICKET_SELECT_FULL,
    })
    const byId = new Map(restored.map((ticket) => [ticket.id, ticket]))

    // Emit real-time events for other clients. Include tabId from header so
    // the originating tab can skip them
    const tabId = request.headers.get('X-Tab-Id') || undefined
    const timestamp = Date.now()
    for (const ticketId of result.ticketIds) {
      projectEvents.emitTicketEvent({
        type: 'ticket.created',
        projectId,
        ticketId,
        userId: user.id,
        tabId,
        timestamp,
      })
    }
    // Subtasks that were attached again and tickets that are linked again.
    // These go to the originating tab too: it has not seen them change.
    for (const ticketId of result.touchedTicketIds) {
      projectEvents.emitTicketEvent({
        type: 'ticket.updated',
        projectId,
        ticketId,
        userId: user.id,
        timestamp,
      })
    }

    return NextResponse.json({
      tickets: result.ticketIds.flatMap((id) => {
        const ticket = byId.get(id)
        return ticket ? [transformTicket(ticket)] : []
      }),
      notes: result.notes,
    })
  } catch (error) {
    return handleApiError(error, 'restore tickets')
  }
}
