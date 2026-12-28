/**
 * Give the files uploaded before the Upload table existed their Upload rows,
 * so the people who could see them in a ticket can still open them now that
 * uploaded files are no longer public by URL.
 *
 * Each file goes to the project of the ticket it is attached to, or else of
 * the ticket whose description or comments embed its URL. Files that nothing
 * refers to get no row and are served to system admins only. The rules are in
 * `src/lib/upload-backfill.ts`.
 *
 * Runs once per database: the first run records that it ran
 * (SystemSettings.uploadRecordsBackfilledAt) and later runs change nothing.
 *
 * Run with: pnpm db:backfill-upload-records (or automatically via pnpm db:push)
 */

import 'dotenv/config'
import { join } from 'node:path'
import { createPrismaClient } from '../src/lib/prisma-client'
import { backfillUploadRecordsOnce } from '../src/lib/upload-backfill'

const prisma = createPrismaClient()

async function main() {
  const outcome = await backfillUploadRecordsOnce(prisma, {
    uploadRoot: join(process.cwd(), 'public', 'uploads'),
  })

  if (!outcome.ran) {
    console.log(
      `Upload records already backfilled (${outcome.backfilledAt.toISOString().slice(0, 10)})`,
    )
    return
  }

  const r = outcome.result
  console.log(
    `Upload records backfilled: ${r.referenced} file(s) referenced by tickets, ` +
      `${r.resolved} assigned to a project ` +
      `(${r.fromAttachments} from attachments, ${r.fromText} from descriptions and comments), ` +
      `${r.alreadyRecorded} already recorded`,
  )
  if (r.sharedBetweenProjects > 0) {
    console.log(
      `  ${r.sharedBetweenProjects} file(s) are referenced from more than one project: ` +
        'each went to the project of its oldest attachment, or else of its oldest mention',
    )
  }
  if (r.unresolved === null) {
    console.log('  No uploads directory here: files on disk were not counted')
  } else if (r.unresolved > 0) {
    console.log(
      `  ${r.unresolved} stored file(s) are referenced by no ticket: only system admins can open them`,
    )
  }
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (e) => {
    console.error('Failed to backfill upload records:', e)
    await prisma.$disconnect()
    process.exit(1)
  })
