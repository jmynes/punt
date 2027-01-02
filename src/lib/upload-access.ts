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
 * undo is served again. A file nothing refers to any more is served as before
 * until `upload-sweep.ts` deletes it with its row, a week later.
 *
 * A file without a project gets one in exactly one way: its uploader puts it
 * on a ticket, by attaching it (`claimUploadsToAttach`) or by saving a
 * description or comment that embeds it (`claimEmbeddedUploads`). Nobody else
 * can, and a file that has a project keeps it.
 *
 * IMPORTANT: server-side only.
 */

import type { Prisma } from '@/generated/prisma/client'
import { ApiError } from '@/lib/api-errors'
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
 * Say that something refers to these files (again), in the transaction that
 * writes the reference: the sweep that deletes unreferenced files
 * (`upload-sweep.ts`) then starts counting anew. Every file counts, whoever
 * it belongs to.
 *
 * This locks the rows, which is what makes the sweep wait for the caller's
 * transaction (and the other way round). So call it before checking that a
 * file is there, and do not skip it for rows that carry no date.
 */
export async function keepUploads(
  client: Prisma.TransactionClient | typeof db,
  paths: readonly string[],
): Promise<void> {
  if (paths.length === 0) return
  await client.upload.updateMany({
    where: { path: { in: [...paths] } },
    data: { unreferencedSince: null },
  })
}

/**
 * The check before stored files are attached to a ticket of `projectId`, in
 * the transaction that attaches them.
 *
 * Each file must belong to that project, or to no project and have been
 * uploaded by `userId`, who attaches it: such a file is given to the project
 * here. Any other file (another project's, somebody else's, one with no
 * Upload row) is refused with the answer a name that matches no file gets, so
 * that a name tells its holder nothing about a file they cannot see. The same
 * for everybody, system admins included: a file stays with one project.
 *
 * @param tx the transaction that writes the attachment rows
 * @param filenames the stored names of the files (`findStoredUpload`)
 * @throws ApiError 400 naming the first file that may not be attached
 */
export async function claimUploadsToAttach(
  tx: Prisma.TransactionClient,
  filenames: readonly string[],
  userId: string,
  projectId: string,
): Promise<void> {
  if (filenames.length === 0) return

  // First: a file the sweep is deleting right now is gone once this returns
  await keepUploads(tx, filenames)

  const uploads = await tx.upload.findMany({
    where: {
      path: { in: [...filenames] },
      OR: [{ projectId }, { projectId: null, uploaderId: userId }],
    },
    select: { path: true },
  })
  const allowed = new Set(uploads.map((upload) => upload.path))
  const refused = filenames.find((filename) => !allowed.has(filename))
  if (refused !== undefined) {
    // The wording of the attachment route for a file that does not exist
    throw new ApiError(400, `${refused} is not an uploaded file`)
  }

  await tx.upload.updateMany({
    where: { path: { in: [...filenames] }, projectId: null, uploaderId: userId },
    data: { projectId },
  })
}

/**
 * Give the files a saved text embeds to the project of the ticket it is saved
 * on: only files that belong to no project yet and that `userId`, who saves
 * the text, uploaded. Call it wherever a description or a comment is saved,
 * with the project of its ticket (which the caller has checked the user may
 * write to).
 *
 * This is for files uploaded without a project (a tab opened before uploads
 * were private, an older MCP server): only their uploader can open them until
 * the uploader says where they belong, which saving them into a ticket does.
 * A URL of somebody else's file, or of a file of another project, changes
 * nothing.
 *
 * @param client the transaction that saves the text, or `db`
 * @returns how many files were given to the project
 */
export async function claimEmbeddedUploads(
  client: Prisma.TransactionClient | typeof db,
  text: string | null | undefined,
  userId: string,
  projectId: string,
): Promise<number> {
  const paths = extractUploadPaths(text)
  if (paths.length === 0) return 0

  await keepUploads(client, paths)
  const { count } = await client.upload.updateMany({
    where: { path: { in: paths }, projectId: null, uploaderId: userId },
    data: { projectId },
  })
  return count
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
