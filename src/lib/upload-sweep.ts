/**
 * Deletes stored files that nothing refers to any more.
 *
 * Removing an attachment or deleting a ticket deletes rows and leaves the
 * files, because both can be undone. This is what removes the files later.
 * A file is deleted only when all of this holds:
 *
 *   - it has an Upload row, and the name POST /api/upload gives a file. Avatars
 *     and branding have no row, and a file without a row is not touched
 *   - no attachment in any project points at it
 *   - no stored text has its address in it: `UPLOAD_TEXT_COLUMNS`, which
 *     includes the history of a ticket (an image taken out of a description is
 *     still in the activity entry that says so)
 *   - that has been so for longer than `UPLOAD_GRACE_PERIOD_MS`, which is much
 *     longer than an undo token lives (`UNDO_TOKEN_TTL_MS`): whatever can still
 *     be restored finds its files
 *   - this server has the file. A process that runs on the same database with
 *     another uploads directory deletes neither file nor row
 *
 * Since when a file has been unreferenced is `Upload.unreferencedSince`. A
 * sweep sets it on the files it finds unreferenced, and a later sweep deletes
 * them. Everything that refers to a file again sets it back to null in its own
 * transaction (`keepUploads` in `upload-access.ts`: attaching, restoring,
 * saving a text), so a file that is removed a second time gets the whole
 * period again. Until it is deleted a file is served as before.
 *
 * Against a file being used again at that moment: the decision to mark or
 * delete is made under a lock on the Upload row, by a query that starts after
 * the lock is held, and `keepUploads` takes the same lock. Either the sweep
 * sees the new reference, or whoever wants to attach the file finds its row
 * gone and is refused.
 *
 * There is no scheduler: `sweepUploadsIfDue` is called by requests, like the
 * cleanup of the rate limit counters, and runs at most once an hour.
 *
 * IMPORTANT: server-side only.
 */

import { Prisma } from '@/generated/prisma/client'
import { afterResponse } from '@/lib/after-response'
import { db } from '@/lib/db'
import { isDemoMode } from '@/lib/demo/demo-config'
import { loggableError } from '@/lib/loggable-error'
import { getUploadRoot } from '@/lib/serve-upload'
import { findStoredUpload } from '@/lib/stored-uploads'
import { isStoredUploadPath } from '@/lib/upload-paths'
import { getFileStorage } from '@/lib/upload-storage'

/** How long a file stays after the last reference to it has gone. */
export const UPLOAD_GRACE_PERIOD_MS = 7 * 24 * 60 * 60 * 1000

/** How often one server process sweeps, at most. */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000

/** Rows looked at (and locked) in one transaction. */
const BATCH_SIZE = 200

/** A transaction reads every text that mentions an upload, which can take a while. */
const TRANSACTION_OPTIONS = { maxWait: 30_000, timeout: 120_000 } as const

/**
 * Every column that can hold the address of an uploaded file, by model. A test
 * (`__tests__/upload-sweep.db.test.ts`) fails for a text or JSON column of the
 * schema that is neither here nor on its list of columns that cannot.
 */
export const UPLOAD_TEXT_COLUMNS: Record<string, readonly string[]> = {
  Attachment: ['url'],
  Ticket: ['title', 'description', 'environment', 'affectedVersion', 'fixVersion', 'estimate'],
  Comment: ['content'],
  TicketActivity: ['oldValue', 'newValue'],
  TicketEdit: ['oldValue', 'newValue'],
  Project: [
    'name',
    'description',
    'agentGuidance',
    'repositoryUrl',
    'localPath',
    'defaultBranch',
    'branchTemplate',
    'monorepoPath',
    'environmentBranches',
    'commitPatterns',
  ],
  Role: ['description'],
  Sprint: ['name', 'goal'],
  ChatSession: ['name'],
  ChatMessage: ['content', 'metadata'],
  User: ['avatar'],
}

/** SystemSettings is one row of settings: all of it is searched. */
const SETTINGS_TABLE = 'SystemSettings'

/** `uploads/<name>`: part of every address of a file, whatever is in front of it. */
const ADDRESS_START = 'uploads/'

/** A query for every stored text that has the address of an upload in it. */
const TEXTS = Prisma.raw(
  [
    ...Object.entries(UPLOAD_TEXT_COLUMNS).flatMap(([table, columns]) =>
      columns.map((column) => ({ table, text: `"${column}"::text` })),
    ),
    { table: SETTINGS_TABLE, text: `to_jsonb("${SETTINGS_TABLE}")::text` },
  ]
    .map(
      ({ table, text }) =>
        `SELECT ${text} AS body FROM "${table}" WHERE strpos(${text}, '${ADDRESS_START}') > 0`,
    )
    .join(' UNION ALL '),
)

/** Which of these stored paths something refers to. Errs on the side of "referred to". */
async function findReferenced(
  client: Prisma.TransactionClient,
  paths: readonly string[],
): Promise<Set<string>> {
  const rows = await client.$queryRaw<{ path: string }[]>`
    WITH texts AS MATERIALIZED (${TEXTS})
    SELECT candidate.path
    FROM unnest(${[...paths]}::text[]) AS candidate(path)
    WHERE EXISTS (
      SELECT 1 FROM texts WHERE strpos(texts.body, ${ADDRESS_START} || candidate.path) > 0
    )
  `
  return new Set(rows.map((row) => row.path))
}

/**
 * Ids of the unmarked rows that look unreferenced. One pass over the texts,
 * however many files are in use; without locks, so only a preselection.
 */
async function findCandidates(): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string; path: string }[]>`
    WITH texts AS MATERIALIZED (${TEXTS}),
    named AS (
      SELECT DISTINCT found[1] AS path
      FROM texts, regexp_matches(texts.body, 'uploads/([A-Za-z0-9_-]+[.][A-Za-z0-9]+)', 'g') AS found
    )
    SELECT "Upload".id, "Upload".path
    FROM "Upload" LEFT JOIN named ON named.path = "Upload".path
    WHERE "Upload"."unreferencedSince" IS NULL AND named.path IS NULL
  `
  return rows.filter((row) => isStoredUploadPath(row.path)).map((row) => row.id)
}

/**
 * Look at some rows again under a lock: a file that is referred to loses its
 * date, one that is not gets today's unless it has one. A row somebody else
 * has locked is being used right now; it is left for the next sweep.
 */
async function updateMarks(ids: readonly string[]): Promise<{ marked: number; cleared: number }> {
  return db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "Upload" WHERE id = ANY(${[...ids]}::text[]) FOR UPDATE SKIP LOCKED
    `
    if (locked.length === 0) return { marked: 0, cleared: 0 }

    // A statement of its own, after the lock: it sees what was committed until then
    const uploads = await tx.upload.findMany({
      where: { id: { in: locked.map((row) => row.id) } },
      select: { id: true, path: true, unreferencedSince: true },
    })
    const referenced = await findReferenced(
      tx,
      uploads.map((upload) => upload.path),
    )
    const toClear = uploads.filter((u) => u.unreferencedSince && referenced.has(u.path))
    const toMark = uploads.filter((u) => !u.unreferencedSince && !referenced.has(u.path))
    if (toClear.length > 0) {
      await tx.upload.updateMany({
        where: { id: { in: toClear.map((upload) => upload.id) } },
        data: { unreferencedSince: null },
      })
    }
    if (toMark.length > 0) {
      await tx.upload.updateMany({
        where: { id: { in: toMark.map((upload) => upload.id) } },
        data: { unreferencedSince: new Date() },
      })
    }
    return { marked: toMark.length, cleared: toClear.length }
  }, TRANSACTION_OPTIONS)
}

/** Delete one file, if the whole rule still holds once its row is locked. */
async function deleteIfUnreferenced(id: string, path: string, cutoff: Date): Promise<boolean> {
  if (!isStoredUploadPath(path)) return false
  // Not on this server: keep the record too
  if (!(await findStoredUpload(path))) return false

  const since = await db.$transaction(async (tx) => {
    // Waits for a transaction that is attaching or embedding the file
    await tx.$queryRaw`SELECT id FROM "Upload" WHERE id = ${id} FOR UPDATE`
    const upload = await tx.upload.findFirst({
      where: { id, path, unreferencedSince: { lte: cutoff } },
      select: { unreferencedSince: true },
    })
    if (!upload) return null
    if ((await findReferenced(tx, [path])).size > 0) return null
    await tx.upload.delete({ where: { id }, select: { id: true } })
    return upload.unreferencedSince
  }, TRANSACTION_OPTIONS)
  if (!since) return false

  // Only after the commit: a row that is rolled back must still have its file
  const storage = getFileStorage()
  try {
    await storage.deleteFile(storage.join(getUploadRoot(), path))
  } catch (error) {
    // Without a row only system admins can open it, and no sweep looks at it again
    console.error(
      `[Uploads] The record of ${path} was deleted, but not the file:`,
      loggableError(error),
    )
    return false
  }
  // console, not logger: logger.info is silent in production, and this is the
  // only trace of a deleted file
  console.info(`[Uploads] Deleted ${path}: nothing has referred to it since ${since.toISOString()}`)
  return true
}

export interface UploadSweepResult {
  /** Files found unreferenced for the first time */
  marked: number
  /** Marked files that something refers to again */
  cleared: number
  /** Names of the deleted files */
  deleted: string[]
}

/** One sweep over all Upload rows. Safe to run at any time, also twice at once. */
export async function sweepUploads(now = new Date()): Promise<UploadSweepResult> {
  const result: UploadSweepResult = { marked: 0, cleared: 0, deleted: [] }

  const marked = await db.upload.findMany({
    where: { unreferencedSince: { not: null } },
    select: { id: true },
  })
  const ids = [...marked.map((upload) => upload.id), ...(await findCandidates())]
  for (let start = 0; start < ids.length; start += BATCH_SIZE) {
    const changed = await updateMarks(ids.slice(start, start + BATCH_SIZE))
    result.marked += changed.marked
    result.cleared += changed.cleared
  }

  const cutoff = new Date(now.getTime() - UPLOAD_GRACE_PERIOD_MS)
  const due = await db.upload.findMany({
    where: { unreferencedSince: { lte: cutoff } },
    select: { id: true, path: true },
    orderBy: { unreferencedSince: 'asc' },
  })
  for (const { id, path } of due) {
    if (await deleteIfUnreferenced(id, path, cutoff)) result.deleted.push(path)
  }
  return result
}

let lastSweepAt = 0

/**
 * Sweep after the response of the current request has been sent, unless this
 * process did so within the last hour. Called where every open tab comes by
 * (GET /api/auth/session: on load, on focus and hourly) and where files come
 * in (POST /api/upload).
 */
export function sweepUploadsIfDue(): void {
  if (isDemoMode()) return
  const now = Date.now()
  if (now - lastSweepAt < SWEEP_INTERVAL_MS) return
  lastSweepAt = now
  afterResponse(() => {
    sweepUploads().catch((error) => {
      // Housekeeping only: never fail the request that happened to trigger it
      console.error('[Uploads] Could not clean up unreferenced files:', loggableError(error))
    })
  })
}
