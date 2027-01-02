import { NextResponse } from 'next/server'
import { handleApiError, notFoundError } from '@/lib/api-utils'
import { requireAttachmentRemoval } from '@/lib/attachment-permissions'
import { requireAuth, requireMembership, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { ATTACHMENT_UNDO_VERSION, type AttachmentUndoData, issueUndoToken } from '@/lib/undo-token'

/**
 * DELETE /api/projects/[projectId]/tickets/[ticketId]/attachments/[attachmentId]
 * Remove an attachment from a ticket.
 *
 * Requires project membership and, for an attachment the user added herself,
 * the right to edit the ticket (`tickets.manage_any`, or `tickets.manage_own`
 * for a ticket she created); `attachments.manage_any` removes any attachment
 * of any ticket (see src/lib/attachment-permissions.ts).
 *
 * Answers `{ success: true, undoToken }`. The token holds the row that was
 * deleted, signed for the user who deleted it; POST .../attachments/restore
 * takes it to put the attachment back exactly as it was (same id, date and
 * uploader), once. It is null when the server cannot sign (no auth secret):
 * the removal then cannot be undone.
 *
 * Only the row is deleted. The file stays in the upload storage, so the
 * removal can be undone and a ticket that is restored later still finds its
 * files. Once nothing has referred to it for a week it is deleted
 * (src/lib/upload-sweep.ts); until then it is served as before.
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ projectId: string; ticketId: string; attachmentId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, ticketId, attachmentId } = await params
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

    // Find the attachment with uploader info
    const attachment = await db.attachment.findFirst({
      where: { id: attachmentId, ticketId },
      select: { id: true, url: true, uploaderId: true },
    })

    if (!attachment) {
      return notFoundError('Attachment')
    }

    // The uploader's own while they may edit the ticket, or any with
    // attachments.manage_any
    await requireAttachmentRemoval(user.id, projectId, ticket.creatorId, attachment.uploaderId)

    // Delete only the row; the file stays in storage (see above). The row as
    // it was deleted is what an undo puts back.
    const deleted = await db.attachment.delete({
      where: { id: attachmentId },
    })
    const undoToken = issueUndoToken(
      { kind: 'attachment', projectId, userId: user.id, version: ATTACHMENT_UNDO_VERSION },
      { attachment: deleted } satisfies AttachmentUndoData,
    )

    // Emit SSE event so other clients refresh the ticket
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitTicketEvent({
      type: 'ticket.updated',
      projectId,
      ticketId,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json({ success: true, undoToken })
  } catch (error) {
    return handleApiError(error, 'delete attachment')
  }
}
