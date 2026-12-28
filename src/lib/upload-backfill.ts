/**
 * Upload rows for files that were stored before the Upload table existed.
 *
 * POST /api/upload writes a row for every file it stores (who stored it, for
 * which project), and that row decides who may read the file
 * (`upload-access.ts`). Older files have none. This derives one from what the
 * database says about each file:
 *
 *   1. an Attachment row: the file belongs to the project of that ticket
 *   2. otherwise a `/uploads/...` URL in a ticket description or a comment:
 *      it belongs to the project of that ticket
 *
 * A file referenced from two projects goes to one of them, deliberately: an
 * attachment wins over an embedded URL, and among several of the same kind
 * the oldest wins (the file was uploaded for that one). Members of the other
 * project stop seeing it.
 *
 * A stored file that nothing refers to gets no row, and a file without a row
 * is served to system admins only.
 *
 * It runs once per database (`backfillUploadRecordsOnce`, from
 * `pnpm db:push`), and on purpose not again: once uploads are private, a
 * later run would hand any still-unowned file to whoever pasted its URL into
 * one of their own tickets in the meantime.
 *
 * Imports are type-only or relative so the standalone script can load this.
 */

import { readdir } from 'node:fs/promises'
import type { Prisma, PrismaClient } from '@/generated/prisma/client'
import { extractUploadPaths, isStoredUploadPath, uploadPathFromUrl } from './upload-paths'

type Client = PrismaClient | Prisma.TransactionClient

const SYSTEM_SETTINGS_ID = 'system-settings'

/** Text that can embed an upload URL. */
const MENTIONS_UPLOAD = { contains: '/uploads/' } as const

export interface UploadBackfillResult {
  /** Distinct stored files that an attachment, a description or a comment refers to */
  referenced: number
  /** Of those, how many already had an Upload row (left untouched) */
  alreadyRecorded: number
  /** Rows written: files that now belong to a project */
  resolved: number
  /** Of the rows written, how many came from an Attachment row */
  fromAttachments: number
  /** Of the rows written, how many came from a description or a comment */
  fromText: number
  /** Referenced files that more than one project refers to (the rule above picked one) */
  sharedBetweenProjects: number
  /**
   * Files in the uploads directory with no row and no reference: served to
   * system admins only. Null when the directory was not given or cannot be read.
   */
  unresolved: number | null
}

interface Owner {
  projectId: string
  uploaderId: string | null
  source: 'attachment' | 'text'
}

/**
 * Write the missing Upload rows. Existing rows are never changed, so running
 * it again writes nothing new for the same data.
 *
 * @param uploadRoot the uploads directory, to count the files nothing refers
 *        to. Optional: the rows do not depend on what is on disk.
 */
export async function backfillUploadRecords(
  client: Client,
  options: { uploadRoot?: string } = {},
): Promise<UploadBackfillResult> {
  const owners = new Map<string, Owner>()
  const projectsByPath = new Map<string, Set<string>>()

  const claim = (path: string, owner: Owner) => {
    // First claim wins: callers go through the references in order of precedence
    if (!owners.has(path)) owners.set(path, owner)
    const projects = projectsByPath.get(path) ?? new Set<string>()
    projects.add(owner.projectId)
    projectsByPath.set(path, projects)
  }

  // 1. Attachments, oldest first
  const attachments = await client.attachment.findMany({
    where: { url: { startsWith: '/uploads/' } },
    select: { url: true, uploaderId: true, ticket: { select: { projectId: true } } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
  for (const attachment of attachments) {
    const path = uploadPathFromUrl(attachment.url)
    if (!path) continue
    claim(path, {
      projectId: attachment.ticket.projectId,
      uploaderId: attachment.uploaderId,
      source: 'attachment',
    })
  }

  // 2. URLs embedded in descriptions and comments, oldest text first. Who
  // uploaded such a file is not known: the author of the text may have pasted
  // somebody else's URL.
  const [tickets, comments] = await Promise.all([
    client.ticket.findMany({
      where: { description: MENTIONS_UPLOAD },
      select: { id: true, description: true, createdAt: true, projectId: true },
    }),
    client.comment.findMany({
      where: { content: MENTIONS_UPLOAD },
      select: {
        id: true,
        content: true,
        createdAt: true,
        ticket: { select: { projectId: true } },
      },
    }),
  ])
  const texts = [
    ...tickets.map((ticket) => ({
      id: ticket.id,
      text: ticket.description,
      createdAt: ticket.createdAt,
      projectId: ticket.projectId,
    })),
    ...comments.map((comment) => ({
      id: comment.id,
      text: comment.content,
      createdAt: comment.createdAt,
      projectId: comment.ticket.projectId,
    })),
  ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
  for (const { text, projectId } of texts) {
    for (const path of extractUploadPaths(text)) {
      claim(path, { projectId, uploaderId: null, source: 'text' })
    }
  }

  const paths = [...owners.keys()]
  const existing = new Set<string>()
  // In batches: `IN (...)` with every path at once can exceed the parameter limit
  for (let start = 0; start < paths.length; start += 1000) {
    const rows = await client.upload.findMany({
      where: { path: { in: paths.slice(start, start + 1000) } },
      select: { path: true },
    })
    for (const row of rows) existing.add(row.path)
  }

  const missing = paths.filter((path) => !existing.has(path))
  for (let start = 0; start < missing.length; start += 1000) {
    await client.upload.createMany({
      data: missing.slice(start, start + 1000).map((path) => {
        const owner = owners.get(path) as Owner
        return { path, projectId: owner.projectId, uploaderId: owner.uploaderId }
      }),
      // A row written since the check above stays as it is
      skipDuplicates: true,
    })
  }

  let unresolved: number | null = null
  if (options.uploadRoot) {
    try {
      const entries = await readdir(options.uploadRoot, { withFileTypes: true })
      const stored = entries
        .filter((entry) => entry.isFile() && isStoredUploadPath(entry.name))
        .map((entry) => entry.name)
        .filter((name) => !owners.has(name))
      let recorded = 0
      for (let start = 0; start < stored.length; start += 1000) {
        recorded += await client.upload.count({
          where: { path: { in: stored.slice(start, start + 1000) } },
        })
      }
      unresolved = stored.length - recorded
    } catch {
      // No uploads directory here (nothing was ever uploaded, or it lives elsewhere)
    }
  }

  return {
    referenced: paths.length,
    alreadyRecorded: existing.size,
    resolved: missing.length,
    fromAttachments: missing.filter((path) => owners.get(path)?.source === 'attachment').length,
    fromText: missing.filter((path) => owners.get(path)?.source === 'text').length,
    sharedBetweenProjects: paths.filter((path) => (projectsByPath.get(path)?.size ?? 0) > 1).length,
    unresolved,
  }
}

export type UploadBackfillOutcome =
  { ran: true; result: UploadBackfillResult } | { ran: false; backfilledAt: Date }

/**
 * Run the backfill unless it has already run on this database, and remember
 * that it has (`SystemSettings.uploadRecordsBackfilledAt`).
 */
export async function backfillUploadRecordsOnce(
  prisma: PrismaClient,
  options: { uploadRoot?: string } = {},
): Promise<UploadBackfillOutcome> {
  const settings = await prisma.systemSettings.findUnique({
    where: { id: SYSTEM_SETTINGS_ID },
    select: { uploadRecordsBackfilledAt: true },
  })
  if (settings?.uploadRecordsBackfilledAt) {
    return { ran: false, backfilledAt: settings.uploadRecordsBackfilledAt }
  }

  const result = await backfillUploadRecords(prisma, options)
  await markUploadRecordsBackfilled(prisma)
  return { ran: true, result }
}

/** Remember that this database's older files have been given their rows. */
export async function markUploadRecordsBackfilled(client: Client): Promise<void> {
  const uploadRecordsBackfilledAt = new Date()
  await client.systemSettings.upsert({
    where: { id: SYSTEM_SETTINGS_ID },
    create: { id: SYSTEM_SETTINGS_ID, uploadRecordsBackfilledAt },
    update: { uploadRecordsBackfilledAt },
    select: { id: true },
  })
}
