/**
 * Who may change the attachments of a ticket.
 *
 * A ticket's attachments are part of the ticket, like its fields and its
 * links: changing them needs the right to edit that ticket
 * (`requireTicketPermission`: `tickets.manage_any`, or `tickets.manage_own`
 * for a ticket the user created). Project membership alone is enough to read
 * them, not to change them.
 *
 *   attach a file            the right to edit the ticket
 *   remove an attachment     the right to edit the ticket, for a file the user
 *                            attached herself; any attachment of any ticket
 *                            with `attachments.manage_any` (moderation)
 *   undo a removal           what removing it takes, checked again when the
 *                            undo arrives
 *
 * IMPORTANT: server-side only.
 */

import { isAllowed } from '@/lib/api-errors'
import {
  requireAttachmentPermission,
  requirePermission,
  requireTicketPermission,
} from '@/lib/auth-helpers'
import { PERMISSIONS } from '@/lib/permissions'

/**
 * Require the right to attach files to a ticket: the right to edit it.
 * @throws ForbiddenError (403)
 */
export async function requireAttachmentAdd(
  userId: string,
  projectId: string,
  ticketCreatorId: string | null,
): Promise<void> {
  await requireTicketPermission(userId, projectId, ticketCreatorId, 'edit')
}

/**
 * Require the right to remove an attachment from a ticket, or to put back one
 * the user removed.
 *
 * @param uploaderId who attached the file (null when that account is gone)
 * @throws ForbiddenError (403)
 */
export async function requireAttachmentRemoval(
  userId: string,
  projectId: string,
  ticketCreatorId: string | null,
  uploaderId: string | null,
): Promise<void> {
  // Somebody else's attachment: moderators only
  await requireAttachmentPermission(userId, projectId, uploaderId, 'delete')
  // The user's own: still a change of the ticket it is on, unless they
  // moderate attachments anyway
  const moderates = await isAllowed(
    requirePermission(userId, projectId, PERMISSIONS.ATTACHMENTS_MANAGE_ANY),
  )
  if (!moderates) {
    await requireTicketPermission(userId, projectId, ticketCreatorId, 'edit')
  }
}
