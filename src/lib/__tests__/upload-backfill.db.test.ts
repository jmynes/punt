/**
 * The backfill that gives files from before the Upload table their rows
 * (real test database; the uploads directory is a sandbox).
 */

import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { backfillUploadRecords, backfillUploadRecordsOnce } from '../upload-backfill'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const A = { id: 'upbf-a', key: 'UPBFA', column: 'upbf-a-col' }
const B = { id: 'upbf-b', key: 'UPBFB', column: 'upbf-b-col' }
const USER = 'upbf-user'

const ATTACHED = 'attached-1700000002001-aaaaaa.pdf'
const EMBEDDED = 'embedded-1700000002002-bbbbbb.png'
const COMMENTED = 'commented-1700000002003-cccccc.png'
const ATTACHED_IN_A_PASTED_IN_B = 'both-1700000002004-dddddd.png'
const ATTACHED_TWICE = 'twice-1700000002005-eeeeee.png'
const PASTED_TWICE = 'pasted-1700000002006-ffffff.png'
const ALREADY_RECORDED = 'recorded-1700000002007-gggggg.png'
const ON_DISK_ONLY = 'stray-1700000002008-hhhhhh.png'
const ALL = [
  ATTACHED,
  EMBEDDED,
  COMMENTED,
  ATTACHED_IN_A_PASTED_IN_B,
  ATTACHED_TWICE,
  PASTED_TWICE,
  ALREADY_RECORDED,
  ON_DISK_ONLY,
]

let uploadRoot: string
let ticketNumber = 0

async function cleanup() {
  await db.upload.deleteMany({ where: { path: { contains: '-17000000020' } } })
  await db.project.deleteMany({ where: { id: { in: [A.id, B.id] } } })
  await db.user.deleteMany({ where: { id: USER } })
}

/** A ticket, optionally with an attachment and a comment, created at a given time. */
async function ticket(
  project: typeof A,
  createdAt: string,
  content: { description?: string; attachment?: string; comment?: string },
) {
  ticketNumber += 1
  const at = new Date(createdAt)
  await db.ticket.create({
    data: {
      id: `upbf-ticket-${ticketNumber}`,
      number: ticketNumber,
      title: `Ticket ${ticketNumber}`,
      order: ticketNumber,
      projectId: project.id,
      columnId: project.column,
      creatorId: USER,
      createdAt: at,
      description: content.description ?? null,
      ...(content.attachment && {
        attachments: {
          create: {
            filename: 'file',
            mimeType: 'application/octet-stream',
            size: 1,
            url: `/uploads/${content.attachment}`,
            uploaderId: USER,
            createdAt: at,
          },
        },
      }),
      ...(content.comment && {
        comments: { create: { authorId: USER, content: content.comment, createdAt: at } },
      }),
    },
  })
}

const rowOf = (path: string) => db.upload.findUnique({ where: { path } })

beforeEach(async () => {
  await cleanup()
  ticketNumber = 0
  await db.user.create({ data: { id: USER, username: USER, name: USER, passwordHash: 'x' } })
  for (const project of [A, B]) {
    await db.project.create({ data: { id: project.id, name: project.key, key: project.key } })
    await db.column.create({
      data: { id: project.column, name: 'To Do', order: 0, projectId: project.id },
    })
  }
  await db.systemSettings.updateMany({ data: { uploadRecordsBackfilledAt: null } })

  uploadRoot = await mkdtemp(join(tmpdir(), 'punt-upload-backfill-'))
  await mkdir(join(uploadRoot, 'avatars'))
  for (const name of [ATTACHED, EMBEDDED, ON_DISK_ONLY, ALREADY_RECORDED]) {
    await writeFile(join(uploadRoot, name), 'x')
  }
  await writeFile(join(uploadRoot, 'avatars', 'a.webp'), 'x')
})

afterEach(async () => {
  await rm(uploadRoot, { recursive: true, force: true })
})

afterAll(async () => {
  await cleanup()
  await db.systemSettings.updateMany({ data: { uploadRecordsBackfilledAt: null } })
})

describe('backfillUploadRecords', () => {
  it('gives an attached file to the project of its ticket, with its uploader', async () => {
    await ticket(A, '2024-01-01', { attachment: ATTACHED })

    await backfillUploadRecords(db)

    expect(await rowOf(ATTACHED)).toMatchObject({ projectId: A.id, uploaderId: USER })
  })

  it('gives a file embedded in a description to the project of that ticket', async () => {
    await ticket(B, '2024-01-01', { description: `Look ![shot](/uploads/${EMBEDDED}) here` })

    await backfillUploadRecords(db)

    // Who uploaded it is not known: the author may have pasted somebody else's URL
    expect(await rowOf(EMBEDDED)).toMatchObject({ projectId: B.id, uploaderId: null })
  })

  it('gives a file embedded in a comment to the project of that ticket', async () => {
    await ticket(B, '2024-01-01', { comment: `<img src="/uploads/${COMMENTED}">` })

    await backfillUploadRecords(db)

    expect(await rowOf(COMMENTED)).toMatchObject({ projectId: B.id, uploaderId: null })
  })

  it('lets the attachment decide when another project only embeds the URL, even earlier', async () => {
    await ticket(B, '2023-01-01', { description: `/uploads/${ATTACHED_IN_A_PASTED_IN_B}` })
    await ticket(A, '2024-01-01', { attachment: ATTACHED_IN_A_PASTED_IN_B })

    const result = await backfillUploadRecords(db)

    expect(await rowOf(ATTACHED_IN_A_PASTED_IN_B)).toMatchObject({ projectId: A.id })
    expect(result.sharedBetweenProjects).toBe(1)
  })

  it('lets the oldest attachment decide between two projects', async () => {
    await ticket(A, '2024-06-01', { attachment: ATTACHED_TWICE })
    await ticket(B, '2024-01-01', { attachment: ATTACHED_TWICE })

    await backfillUploadRecords(db)

    expect(await rowOf(ATTACHED_TWICE)).toMatchObject({ projectId: B.id })
  })

  it('lets the oldest mention decide between two projects', async () => {
    await ticket(A, '2024-06-01', { description: `![x](/uploads/${PASTED_TWICE})` })
    await ticket(B, '2024-01-01', { comment: `![x](/uploads/${PASTED_TWICE})` })

    await backfillUploadRecords(db)

    expect(await rowOf(PASTED_TWICE)).toMatchObject({ projectId: B.id })
  })

  it('never changes a row that exists', async () => {
    await db.upload.create({ data: { path: ALREADY_RECORDED, projectId: null, uploaderId: USER } })
    await ticket(A, '2024-01-01', { attachment: ALREADY_RECORDED })

    const result = await backfillUploadRecords(db)

    expect(await rowOf(ALREADY_RECORDED)).toMatchObject({ projectId: null, uploaderId: USER })
    expect(result).toMatchObject({ referenced: 1, alreadyRecorded: 1, resolved: 0 })
  })

  it('writes no row for avatars, other sites, or a file nothing refers to', async () => {
    await ticket(A, '2024-01-01', {
      description: '![me](/uploads/avatars/a.webp) ![x](https://example.com/images/x.png)',
    })

    const result = await backfillUploadRecords(db, { uploadRoot })

    expect(await db.upload.count({ where: { path: { in: [...ALL, 'a.webp', 'x.png'] } } })).toBe(0)
    expect(await rowOf(ON_DISK_ONLY)).toBeNull()
    expect(result.referenced).toBe(0)
  })

  it('reports what it did, and counts the stored files that nothing refers to', async () => {
    await ticket(A, '2024-01-01', { attachment: ATTACHED })
    await ticket(A, '2024-01-02', { description: `![a](/uploads/${EMBEDDED})` })
    await db.upload.create({ data: { path: ALREADY_RECORDED, projectId: null, uploaderId: USER } })

    const result = await backfillUploadRecords(db, { uploadRoot })

    expect(result).toEqual({
      referenced: 2,
      alreadyRecorded: 0,
      resolved: 2,
      fromAttachments: 1,
      fromText: 1,
      sharedBetweenProjects: 0,
      // ON_DISK_ONLY. Not the avatar, and not the file that has a row already
      unresolved: 1,
    })
  })

  it('does not count files when there is no uploads directory', async () => {
    const result = await backfillUploadRecords(db, { uploadRoot: join(uploadRoot, 'missing') })
    expect(result.unresolved).toBeNull()
  })

  it('changes nothing when it runs again', async () => {
    await ticket(A, '2024-01-01', { attachment: ATTACHED })
    await backfillUploadRecords(db)
    const before = await rowOf(ATTACHED)

    const again = await backfillUploadRecords(db)

    expect(again).toMatchObject({ referenced: 1, alreadyRecorded: 1, resolved: 0 })
    expect(await rowOf(ATTACHED)).toEqual(before)
  })
})

describe('backfillUploadRecordsOnce', () => {
  it('runs on a database that has not been backfilled, and records that it ran', async () => {
    await ticket(A, '2024-01-01', { attachment: ATTACHED })

    const outcome = await backfillUploadRecordsOnce(db)

    expect(outcome).toMatchObject({ ran: true, result: { resolved: 1 } })
    const settings = await db.systemSettings.findUniqueOrThrow({ where: { id: 'system-settings' } })
    expect(settings.uploadRecordsBackfilledAt).toBeInstanceOf(Date)
  })

  it('does not run a second time: a URL pasted after the first run claims nothing', async () => {
    await backfillUploadRecordsOnce(db)

    // After the upgrade somebody embeds the URL of a file nobody owns in a
    // ticket of their own project, hoping the next `pnpm db:push` hands it over
    await ticket(B, '2025-01-01', { description: `![mine now](/uploads/${ON_DISK_ONLY})` })
    await ticket(B, '2025-01-01', { attachment: ON_DISK_ONLY })
    const outcome = await backfillUploadRecordsOnce(db, { uploadRoot })

    expect(outcome.ran).toBe(false)
    expect(await rowOf(ON_DISK_ONLY)).toBeNull()
  })
})

describe('upgrading an installation that already has uploads', () => {
  it('`pnpm db:push` records them, after the schema is in place', () => {
    const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts as Record<
      string,
      string
    >

    expect(scripts['db:push']).toMatch(
      /^prisma db push && .*&& tsx prisma\/backfill-upload-records\.ts( &&|$)/,
    )
    expect(scripts['db:backfill-upload-records']).toBe('tsx prisma/backfill-upload-records.ts')
  })
})
