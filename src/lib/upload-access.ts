/**
 * Who may read an uploaded file, and the Upload rows that decide it.
 *
 * Avatars and branding are public (`isPublicUploadPath`). Every other file
 * under `/uploads/` belongs to at most one project, recorded in its Upload
 * row when POST /api/upload stores it:
 *
 *   row with a project      whoever can see that project (`visibleProjectsWhere`:
 *                           its members, and system admins)
 *   row without a project   the user who uploaded it, and system admins
 *   no row                  system admins only
 *
 * The row is the only thing consulted. An Attachment row or a URL pasted into
 * a description in another project gives nobody access: a file changes
 * project only when its ticket does (`moveTicketUploads`). Rows and files are
 * never deleted here, so an attachment that is removed and then restored by
 * undo is served again.
 *
 * IMPORTANT: server-side only.
 */

import type { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import { type ProjectViewer, visibleProjectsWhere } from '@/lib/project-visibility'
import { extractUploadPaths, uploadPathFromUrl } from '@/lib/upload-paths'

/**
 * Whether `viewer` may read the stored file at `path` (exactly as stored: no
 * normalisation, no pattern matching). One indexed lookup; a system admin
 * needs none. Says nothing about whether the file still exists on disk.
 */
export async function canReadUpload(viewer: ProjectViewer, path: string): Promise<boolean> {
  if (viewer.isSystemAdmin) return true

  const upload = await db.upload.findFirst({
    where: {
      path,
      OR: [{ projectId: null, uploaderId: viewer.id }, { project: visibleProjectsWhere(viewer) }],
    },
    select: { id: true },
  })
  return upload !== null
}

/**
 * Record files that were just stored.
 *
 * @param paths stored paths (the part of each URL after `/uploads/`)
 * @param uploaderId who stored them
 * @param projectId the project they belong to, which the caller has checked
 *        the uploader is a member of; null when the request named none
 */
export async function recordUploads(
  paths: readonly string[],
  uploaderId: string,
  projectId: string | null,
): Promise<void> {
  if (paths.length === 0) return
  await db.upload.createMany({
    data: paths.map((path) => ({ path, uploaderId, projectId })),
  })
}

/**
 * Take a ticket's files along when the ticket moves to another project: the
 * files attached to it and the ones its description and comments embed.
 *
 * Only files that belong to the project the ticket leaves are moved. A file
 * of a third project that the ticket merely links to stays where it is.
 *
 * @param tx the transaction that moves the ticket
 */
export async function moveTicketUploads(
  tx: Prisma.TransactionClient,
  ticketId: string,
  sourceProjectId: string,
  targetProjectId: string,
): Promise<void> {
  const ticket = await tx.ticket.findUnique({
    where: { id: ticketId },
    select: {
      description: true,
      attachments: { select: { url: true } },
      comments: { select: { content: true } },
    },
  })
  if (!ticket) return

  const paths = new Set<string>(extractUploadPaths(ticket.description))
  for (const attachment of ticket.attachments) {
    const path = uploadPathFromUrl(attachment.url)
    if (path) paths.add(path)
  }
  for (const comment of ticket.comments) {
    for (const path of extractUploadPaths(comment.content)) paths.add(path)
  }
  if (paths.size === 0) return

  await tx.upload.updateMany({
    where: { path: { in: [...paths] }, projectId: sourceProjectId },
    data: { projectId: targetProjectId },
  })
}
