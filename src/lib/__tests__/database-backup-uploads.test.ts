/**
 * A restored backup keeps its uploaded files readable (real test database).
 *
 * Who may read a stored file is decided by its Upload row. A backup carries
 * those rows and the import restores them as they were. A backup made before
 * uploads were exported has none: the import then derives them from the
 * imported tickets. Without either, every attachment of a restored database
 * would be served to system admins only.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { exportDatabase } from '@/lib/database-export'
import { importDatabase } from '@/lib/database-import'
import { db } from '@/lib/db'
import { canReadUpload } from '@/lib/upload-access'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const PROJECT = { id: 'bkup-project', key: 'BKUP', column: 'bkup-col' }
const MEMBER = 'bkup-member'
const OUTSIDER = 'bkup-outsider'

const ATTACHED = 'attached-1700000003001-aaaaaa.pdf'
const EMBEDDED = 'embedded-1700000003002-bbbbbb.png'
const STALE = 'stale-1700000003003-cccccc.png'

async function wipe() {
  await db.upload.deleteMany()
  await db.attachment.deleteMany()
  await db.comment.deleteMany()
  await db.ticket.deleteMany()
  await db.projectMember.deleteMany()
  await db.column.deleteMany()
  await db.role.deleteMany()
  await db.project.deleteMany()
  await db.user.deleteMany()
  await db.systemSettings.deleteMany()
}

beforeEach(async () => {
  await wipe()
  await db.user.createMany({
    data: [MEMBER, OUTSIDER].map((id) => ({ id, username: id, name: id, passwordHash: 'x' })),
  })
  await db.project.create({ data: { id: PROJECT.id, name: 'Backup', key: PROJECT.key } })
  await db.column.create({
    data: { id: PROJECT.column, name: 'To Do', order: 0, projectId: PROJECT.id },
  })
  const role = await db.role.create({
    data: { name: 'Member', projectId: PROJECT.id, position: 1, permissions: [] },
  })
  await db.projectMember.create({
    data: { userId: MEMBER, projectId: PROJECT.id, roleId: role.id },
  })
  await db.ticket.create({
    data: {
      id: 'bkup-ticket',
      number: 1,
      title: 'With files',
      order: 0,
      projectId: PROJECT.id,
      columnId: PROJECT.column,
      creatorId: MEMBER,
      description: `![shot](/uploads/${EMBEDDED})`,
      attachments: {
        create: {
          filename: 'spec.pdf',
          mimeType: 'application/pdf',
          size: 1,
          url: `/uploads/${ATTACHED}`,
          uploaderId: MEMBER,
        },
      },
    },
  })
  await db.upload.createMany({
    data: [
      { path: ATTACHED, uploaderId: MEMBER, projectId: PROJECT.id },
      { path: EMBEDDED, uploaderId: MEMBER, projectId: PROJECT.id },
    ],
  })
})

afterEach(wipe)

const viewer = (id: string) => ({ id, isSystemAdmin: false })

describe('importing a backup', () => {
  it('gives the imported attachments and embedded images back to their project', async () => {
    const data = await exportDatabase()
    // The rows of the database being replaced do not survive the import
    await db.upload.create({ data: { path: STALE, uploaderId: OUTSIDER, projectId: null } })

    const result = await importDatabase(data)
    expect(result.success).toBe(true)

    expect(await canReadUpload(viewer(MEMBER), ATTACHED)).toBe(true)
    expect(await canReadUpload(viewer(MEMBER), EMBEDDED)).toBe(true)
    expect(await canReadUpload(viewer(OUTSIDER), ATTACHED)).toBe(false)
    expect(await canReadUpload(viewer(OUTSIDER), EMBEDDED)).toBe(false)
    expect(await db.upload.findUnique({ where: { path: STALE } })).toBeNull()
  })

  it('restores the rows of the backup as they were: uploader, project and time', async () => {
    const before = await db.upload.findMany({ orderBy: { path: 'asc' } })
    const data = await exportDatabase()
    expect(data.uploads?.map((upload) => upload.path).sort()).toEqual([ATTACHED, EMBEDDED].sort())

    await importDatabase(data)

    expect(await db.upload.findMany({ orderBy: { path: 'asc' } })).toEqual(before)
  })

  it('derives nothing when the backup carries its rows', async () => {
    // The description mentions a file that has no row: it gets none
    await db.ticket.update({
      where: { id: 'bkup-ticket' },
      data: { description: `![shot](/uploads/${EMBEDDED}) ![x](/uploads/${STALE})` },
    })
    const data = await exportDatabase()

    await importDatabase(data)

    expect(await db.upload.findUnique({ where: { path: STALE } })).toBeNull()
    expect(await canReadUpload(viewer(MEMBER), STALE)).toBe(false)
  })

  it('derives the rows from the tickets for a backup made before uploads were exported', async () => {
    const { uploads: _, ...data } = await exportDatabase()

    await importDatabase(data)

    expect(await canReadUpload(viewer(MEMBER), ATTACHED)).toBe(true)
    expect(await canReadUpload(viewer(MEMBER), EMBEDDED)).toBe(true)
    expect(await canReadUpload(viewer(OUTSIDER), ATTACHED)).toBe(false)
    expect(await canReadUpload(viewer(OUTSIDER), EMBEDDED)).toBe(false)
  })

  it('skips a row whose path no stored upload can have', async () => {
    const data = await exportDatabase()
    data.uploads = [
      ...(data.uploads ?? []),
      ...['avatars/someone.webp', '../outside.png', 'sub/folder.png'].map((path, index) => ({
        id: `bkup-bad-${index}`,
        path,
        createdAt: new Date().toISOString(),
        uploaderId: MEMBER,
        projectId: PROJECT.id,
      })),
    ]

    const result = await importDatabase(data)

    expect(result.success).toBe(true)
    expect((await db.upload.findMany()).map((upload) => upload.path).sort()).toEqual(
      [ATTACHED, EMBEDDED].sort(),
    )
  })

  it('records that the imported database needs no further backfill', async () => {
    const data = await exportDatabase()

    await importDatabase(data)

    const settings = await db.systemSettings.findUnique({ where: { id: 'system-settings' } })
    expect(settings?.uploadRecordsBackfilledAt).toBeInstanceOf(Date)
  })
})
