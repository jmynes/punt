import { NextResponse } from 'next/server'
import { z } from 'zod'
import { ApiError } from '@/lib/api-errors'
import { badRequestError, handleApiError, notFoundError, validationError } from '@/lib/api-utils'
import { requireAttachmentRemoval } from '@/lib/attachment-permissions'
import { requireAuth, requireMembership, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { findStoredUpload, lockAttachmentChanges, storedUploadName } from '@/lib/stored-uploads'
import { getSystemSettings } from '@/lib/system-settings'
import {
  ATTACHMENT_UNDO_VERSION,
  type AttachmentUndoData,
  UNDO_ALREADY_USED_MESSAGE,
  UndoTokenError,
  verifyUndoToken,
} from '@/lib/undo-token'
import { claimUndoTokens } from '@/lib/undo-token-store'
import { keepUploads } from '@/lib/upload-access'

/** Most attachments one request may put back: more than a ticket can hold. */
const MAX_TOKENS = 100

const restoreAttachmentsSchema = z.object({
  undoTokens: z.array(z.string().min(1)).min(1).max(MAX_TOKENS),
})

/**
 * POST /api/projects/[projectId]/tickets/[ticketId]/attachments/restore
 * Undo the removal of attachments
 *
 * Body: `{ undoTokens }`, the tokens DELETE .../attachments/[attachmentId]
 * answered with. Nothing else is accepted: the rows that come back are the
 * rows the server deleted (same id, date, uploader, file), never something the
 * request describes.
 *
 * Requires project membership, and every token must have been issued to the
 * user making the request, for an attachment of this ticket. Putting an
 * attachment back takes what removing it took, checked again now: the right
 * to edit the ticket for a file the user attached herself, or
 * `attachments.manage_any` (see src/lib/attachment-permissions.ts). All of
 * the attachments are put back, or none.
 *
 * Answers `{ attachments, alreadyRestored }` with the rows in request order. A
 * token works once: the same request sent again writes nothing and lists the
 * attachments, which are still there, in `alreadyRestored`.
 *
 * Errors: 400 not a valid token (or one for another ticket), or the ticket
 * would hold more attachments than allowed; 403 issued to another user or
 * project, or the user may no longer change the ticket's attachments; 409 the file is attached to a ticket again; 410 expired, already
 * used (and the attachment removed again since), made by another version of
 * the app, or the file is no longer stored.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ projectId: string; ticketId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, ticketId } = await params
    const projectId = await requireProjectByKey(projectKey)

    await requireMembership(user.id, projectId)

    // Verify ticket exists and belongs to project
    const ticket = await db.ticket.findFirst({
      where: { id: ticketId, projectId },
      select: { id: true, creatorId: true },
    })

    if (!ticket) {
      return notFoundError('Ticket')
    }

    const parsed = restoreAttachmentsSchema.safeParse(await request.json())
    if (!parsed.success) {
      return validationError(parsed)
    }

    const tokens = parsed.data.undoTokens.map((token) =>
      verifyUndoToken<AttachmentUndoData>(token, {
        kind: 'attachment',
        projectId,
        userId: user.id,
        version: ATTACHMENT_UNDO_VERSION,
      }),
    )
    if (tokens.some((token) => token.data.attachment.ticketId !== ticketId)) {
      return badRequestError('This undo is not valid')
    }
    // Whoever may no longer remove these attachments may not put them back
    // either (the right to edit the ticket can have gone since the removal)
    for (const token of tokens) {
      await requireAttachmentRemoval(
        user.id,
        projectId,
        ticket.creatorId,
        token.data.attachment.uploaderId,
      )
    }
    const ids = tokens.map((token) => token.data.attachment.id)
    if (new Set(ids).size !== ids.length) {
      return badRequestError('The same attachment cannot be restored twice in one request')
    }

    const settings = await getSystemSettings()

    const alreadyRestored = await db.$transaction(async (tx) => {
      // One request at a time per ticket and per file, as for attaching: the
      // limit and "a file is attached once" are checked below, then written
      const filenames = tokens.flatMap((token) => storedUploadName(token.data.attachment.url) ?? [])
      await lockAttachmentChanges(tx, ticketId, filenames)
      // In use again, as far as the sweep of unreferenced files is concerned
      await keepUploads(tx, filenames)

      // Each token works once. Recorded here, in the transaction that
      // restores: both happen or neither does.
      const used = await claimUndoTokens(tx, tokens)
      const fresh = tokens.filter((token) => !used.has(token.id)).map((token) => token.data)
      const spentIds = tokens
        .filter((token) => used.has(token.id))
        .map((token) => token.data.attachment.id)

      // A used token did its work. If the attachment is still there this is
      // the same request again; if not, it was removed since and only the
      // token of that removal can bring it back.
      const stillThere =
        spentIds.length > 0
          ? await tx.attachment.count({ where: { id: { in: spentIds }, ticketId } })
          : 0
      if (stillThere < spentIds.length) {
        throw new UndoTokenError(410, UNDO_ALREADY_USED_MESSAGE)
      }
      if (fresh.length === 0) return spentIds

      // The files must still be there to point at. (A row that pointed
      // somewhere else, from an import, comes back as it was.)
      for (const { attachment } of fresh) {
        const stored = storedUploadName(attachment.url)
        if (stored && !(await findStoredUpload(stored))) {
          throw new ApiError(
            410,
            `${attachment.filename} cannot be restored: its file is no longer stored`,
          )
        }
      }

      // A file is attached once: it may have been attached again since
      const attachedAgain = await tx.attachment.findFirst({
        where: {
          OR: [
            { id: { in: fresh.map(({ attachment }) => attachment.id) } },
            { url: { in: fresh.map(({ attachment }) => attachment.url) } },
          ],
        },
        select: { filename: true },
      })
      if (attachedAgain) {
        throw new ApiError(
          409,
          `${attachedAgain.filename} cannot be restored: the file is attached to a ticket again`,
        )
      }

      const existingCount = await tx.attachment.count({ where: { ticketId } })
      if (existingCount + fresh.length > settings.maxAttachmentsPerTicket) {
        throw new ApiError(
          400,
          `Cannot restore ${fresh.length} attachments. Ticket already has ${existingCount} of ${settings.maxAttachmentsPerTicket} maximum attachments.`,
        )
      }

      // An uploader whose account was deleted since: the row comes back as
      // the deletion would have left it, without the user and pointing at the
      // record of the deleted account (see @/lib/deleted-users)
      const uploaderIds = [
        ...new Set(fresh.flatMap(({ attachment }) => attachment.uploaderId ?? [])),
      ]
      const uploaders =
        uploaderIds.length > 0
          ? await tx.user.findMany({ where: { id: { in: uploaderIds } }, select: { id: true } })
          : []
      const existingUploaders = new Set(uploaders.map((uploader) => uploader.id))

      await tx.attachment.createMany({
        data: fresh.map(({ attachment }) => {
          const uploaderGone =
            attachment.uploaderId !== null && !existingUploaders.has(attachment.uploaderId)
          return {
            ...attachment,
            uploaderId: uploaderGone ? null : attachment.uploaderId,
            deletedUploaderId: uploaderGone ? attachment.uploaderId : attachment.deletedUploaderId,
          }
        }),
      })
      return spentIds
    })

    const restored = await db.attachment.findMany({ where: { id: { in: ids }, ticketId } })
    const byId = new Map(restored.map((attachment) => [attachment.id, attachment]))

    // Emit SSE event so other clients refresh the ticket
    if (alreadyRestored.length < ids.length) {
      const tabId = request.headers.get('X-Tab-Id') || undefined
      projectEvents.emitTicketEvent({
        type: 'ticket.updated',
        projectId,
        ticketId,
        userId: user.id,
        tabId,
        timestamp: Date.now(),
      })
    }

    return NextResponse.json({
      attachments: ids.flatMap((id) => byId.get(id) ?? []),
      alreadyRestored,
    })
  } catch (error) {
    return handleApiError(error, 'restore attachments')
  }
}
