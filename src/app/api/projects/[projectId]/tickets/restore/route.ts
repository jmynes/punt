import { NextResponse } from 'next/server'
import { z } from 'zod'
import { badRequestError, handleApiError, validationError } from '@/lib/api-utils'
import { requireAuth, requireMembership, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { TICKET_SELECT_FULL, transformTicket } from '@/lib/prisma-selects'
import { MAX_TICKETS_PER_BATCH } from '@/lib/ticket-create'
import {
  lockProject,
  TicketRestoreConflictError,
  ticketAllocationTransactionOptions,
} from '@/lib/ticket-number'
import {
  restoreTicketSnapshots,
  TICKET_SNAPSHOT_VERSION,
  type TicketRestoreResult,
  type TicketSnapshot,
} from '@/lib/ticket-snapshot'
import { UNDO_ALREADY_USED_MESSAGE, UndoTokenError, verifyUndoToken } from '@/lib/undo-token'
import { claimUndoTokens } from '@/lib/undo-token-store'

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
 * Answers `{ tickets, notes, alreadyRestored }` with the tickets in request
 * order. Something a ticket referred to that was deleted in the meantime (a
 * label, its sprint) is left out rather than failing the restore; `notes` says
 * what was left out.
 *
 * A token works once. The restore records it as used in the transaction that
 * restores, so of two requests with the same token exactly one restores. A
 * used token is never acted on again:
 * - while the ticket it restored is still there, nothing is written and the
 *   ticket is answered as it is now, its id listed in `alreadyRestored` (the
 *   same request sent again, for instance after a timeout),
 * - once that ticket is gone again, the request is refused (410): the token of
 *   an earlier deletion cannot roll a ticket back.
 *
 * Errors: 400 not a valid token, 403 issued to another user or project,
 * 410 expired, already used, or made by another version of the app,
 * 409 the ticket's number or id is in use by something else.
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

    const tokens = parsed.data.undoTokens.map((token) =>
      verifyUndoToken<TicketSnapshot>(token, {
        kind: 'ticket',
        projectId,
        userId: user.id,
        version: TICKET_SNAPSHOT_VERSION,
      }),
    )
    const ids = new Set(tokens.map((token) => token.data.ticket.id))
    if (ids.size !== tokens.length) {
      return badRequestError('The same ticket cannot be restored twice in one request')
    }

    let result: TicketRestoreResult
    let alreadyRestored: string[]
    try {
      ;({ result, alreadyRestored } = await db.$transaction(async (tx) => {
        // The project's lock first, as every writer of its tickets takes it
        await lockProject(tx, projectId)

        // Each token works once. Recorded here, in the transaction that
        // restores: both happen or neither does.
        const used = await claimUndoTokens(tx, tokens)
        const fresh = tokens.filter((token) => !used.has(token.id))
        const spent = tokens.filter((token) => used.has(token.id))

        // A used token did its work. If the ticket is still there this is the
        // same request again; if not, the ticket was deleted since and only
        // the token of that deletion can bring it back.
        const spentTicketIds = spent.map((token) => token.data.ticket.id)
        const stillThere =
          spentTicketIds.length > 0
            ? await tx.ticket.findMany({
                where: { id: { in: spentTicketIds }, projectId },
                select: { id: true },
              })
            : []
        if (stillThere.length < spentTicketIds.length) {
          throw new UndoTokenError(410, UNDO_ALREADY_USED_MESSAGE)
        }

        const restoredNow: TicketRestoreResult =
          fresh.length > 0
            ? await restoreTicketSnapshots(
                tx,
                projectId,
                fresh.map((token) => token.data),
              )
            : { ticketIds: [], notes: [], touchedTicketIds: [] }
        return { result: restoredNow, alreadyRestored: spentTicketIds }
      }, ticketAllocationTransactionOptions(tokens.length)))
    } catch (error) {
      if (error instanceof TicketRestoreConflictError) {
        return NextResponse.json({ error: error.message }, { status: 409 })
      }
      throw error
    }

    // In request order, restored now or before
    const ticketIds = tokens.map((token) => token.data.ticket.id)

    const restored = await db.ticket.findMany({
      where: { id: { in: ticketIds } },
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
      tickets: ticketIds.flatMap((id) => {
        const ticket = byId.get(id)
        return ticket ? [transformTicket(ticket)] : []
      }),
      notes: result.notes,
      alreadyRestored,
    })
  } catch (error) {
    return handleApiError(error, 'restore tickets')
  }
}
