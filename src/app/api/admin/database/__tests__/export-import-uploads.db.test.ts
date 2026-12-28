/**
 * A backup carries every uploaded file of the exported projects, not only
 * the attachments, and the record of who may read each (real export and
 * import handlers, test database, a temporary uploads directory; the session
 * and the password confirmation are stand-ins).
 *
 * An image embedded in a description or a comment is a stored file with an
 * Upload row and no Attachment row. An export used to leave such files out,
 * and the import guessed their rows from the imported text.
 */

import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { canReadUpload } from '@/lib/upload-access'

const ADMIN = 'rt-admin'
const MEMBER = 'rt-member'
const OUTSIDER = 'rt-outsider'

const uploads = vi.hoisted(() => ({ root: '' }))

vi.mock('@/lib/serve-upload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/serve-upload')>()),
  getUploadRoot: () => uploads.root,
}))
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => ({ user: { id: ADMIN } })) }))
// The password confirmation is not what is tested here
vi.mock('@/lib/reauth', () => ({ requireReauth: vi.fn(async () => null) }))

import { POST as exportBackup } from '../export/route'
import { POST as importBackup } from '../import/route'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const PROJECT = { id: 'rt-project', key: 'RTUP', column: 'rt-col' }
const OTHER = { id: 'rt-other', key: 'RTOT', column: 'rt-other-col' }

/** Attached to a ticket */
const ATTACHED = 'attached-1700000005001-aaaaaa.pdf'
/** Embedded in a description: an Upload row, no Attachment row */
const EMBEDDED = 'embedded-1700000005002-bbbbbb.png'
/** Embedded in a comment */
const IN_COMMENT = 'comment-1700000005003-cccccc.png'
/** Uploaded without a project: only its uploader may read it */
const PRIVATE = 'private-1700000005004-dddddd.png'
/** A file of the project that no text refers to (the image was removed again) */
const UNREFERENCED = 'unreferenced-1700000005005-eeeeee.png'
/** In a description of the project, but the file has no Upload row */
const NO_ROW = 'norow-1700000005006-ffffff.png'
/** A file of the other project */
const OTHER_FILE = 'other-1700000005007-gggggg.png'

const RECORDED = [ATTACHED, EMBEDDED, IN_COMMENT, PRIVATE, UNREFERENCED, OTHER_FILE]
const ON_DISK = [...RECORDED, NO_ROW]
const bytesOf = (name: string) => Buffer.from(`bytes of ${name}`)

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

async function emptyUploadsDirectory() {
  await rm(uploads.root, { recursive: true, force: true })
  uploads.root = await mkdtemp(join(tmpdir(), 'punt-export-import-'))
}

beforeAll(async () => {
  uploads.root = await mkdtemp(join(tmpdir(), 'punt-export-import-'))
})

beforeEach(async () => {
  await wipe()
  await emptyUploadsDirectory()
  await db.user.createMany({
    data: [ADMIN, MEMBER, OUTSIDER].map((id) => ({
      id,
      username: id,
      name: id,
      passwordHash: 'x',
      isSystemAdmin: id === ADMIN,
    })),
  })
  for (const project of [PROJECT, OTHER]) {
    await db.project.create({ data: { id: project.id, name: project.key, key: project.key } })
    await db.column.create({
      data: { id: project.column, name: 'To Do', order: 0, projectId: project.id },
    })
  }
  const role = await db.role.create({
    data: { name: 'Member', projectId: PROJECT.id, position: 1, permissions: [] },
  })
  await db.projectMember.create({
    data: { userId: MEMBER, projectId: PROJECT.id, roleId: role.id },
  })
  await db.ticket.create({
    data: {
      id: 'rt-ticket',
      number: 1,
      title: 'With files',
      order: 0,
      projectId: PROJECT.id,
      columnId: PROJECT.column,
      creatorId: MEMBER,
      description: `![shot](/uploads/${EMBEDDED}) and ![old](/uploads/${NO_ROW})`,
      attachments: {
        create: {
          filename: 'spec.pdf',
          mimeType: 'application/pdf',
          size: bytesOf(ATTACHED).length,
          url: `/uploads/${ATTACHED}`,
          uploaderId: MEMBER,
        },
      },
      comments: {
        create: { content: `See ![this](/uploads/${IN_COMMENT})`, authorId: MEMBER },
      },
    },
  })
  await db.ticket.create({
    data: {
      id: 'rt-other-ticket',
      number: 1,
      title: 'Elsewhere',
      order: 0,
      projectId: OTHER.id,
      columnId: OTHER.column,
      creatorId: OUTSIDER,
      description: `![theirs](/uploads/${OTHER_FILE})`,
    },
  })
  await db.upload.createMany({
    data: [
      { path: ATTACHED, uploaderId: MEMBER, projectId: PROJECT.id },
      { path: EMBEDDED, uploaderId: MEMBER, projectId: PROJECT.id },
      { path: IN_COMMENT, uploaderId: MEMBER, projectId: PROJECT.id },
      { path: PRIVATE, uploaderId: MEMBER, projectId: null },
      { path: UNREFERENCED, uploaderId: MEMBER, projectId: PROJECT.id },
      { path: OTHER_FILE, uploaderId: OUTSIDER, projectId: OTHER.id },
    ],
  })
  for (const name of ON_DISK) await writeFile(join(uploads.root, name), bytesOf(name))
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterAll(async () => {
  await wipe()
  await rm(uploads.root, { recursive: true, force: true })
})

const post = (path: string, body: unknown) =>
  new Request(`http://localhost/api/admin/database/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

async function exportArchive(options: Record<string, unknown> = {}) {
  const response = await exportBackup(
    post('export', { includeAttachments: true, confirmPassword: 'not-checked-here', ...options }),
  )
  expect(response.status).toBe(200)
  return Buffer.from(await response.arrayBuffer())
}

async function importArchive(archive: Buffer) {
  const response = await importBackup(
    post('import', {
      content: archive.toString('base64'),
      confirmPassword: 'not-checked-here',
      confirmText: 'REPLACE ALL DATA',
    }),
  )
  return { status: response.status, body: await response.json() }
}

const uploadRows = async () =>
  (
    await db.upload.findMany({
      select: { path: true, uploaderId: true, projectId: true, createdAt: true },
      orderBy: { path: 'asc' },
    })
  ).map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }))

const filesInArchive = async (archive: Buffer) =>
  Object.keys((await JSZip.loadAsync(archive)).files)
    .filter((name) => name.startsWith('files/') && !name.endsWith('/'))
    .sort()

const viewer = (id: string) => ({ id, isSystemAdmin: false })

describe('exporting with files', () => {
  it('carries every recorded upload of the exported projects, attached or not', async () => {
    const archive = await exportArchive()

    expect(await filesInArchive(archive)).toEqual(
      RECORDED.map((name) => `files/uploads/${name}`).sort(),
    )
  })

  it('leaves out the files of an excluded project, and their records', async () => {
    const archive = await exportArchive({ excludeProjectIds: [OTHER.id] })

    expect(await filesInArchive(archive)).not.toContain(`files/uploads/${OTHER_FILE}`)
    const backup = JSON.parse(
      (await (await JSZip.loadAsync(archive)).file('backup.json')?.async('string')) as string,
    )
    const paths = backup.data.uploads.map((upload: { path: string }) => upload.path).sort()
    expect(paths).toEqual(RECORDED.filter((name) => name !== OTHER_FILE).sort())
  })

  it('reads only from the uploads directory, whatever an attachment row points at', async () => {
    // A row from an earlier import can point anywhere
    await db.attachment.create({
      data: {
        filename: 'package.json',
        mimeType: 'application/json',
        size: 1,
        url: '/../package.json',
        ticketId: 'rt-ticket',
      },
    })

    const names = await filesInArchive(await exportArchive())

    expect(names).toEqual(RECORDED.map((name) => `files/uploads/${name}`).sort())
  })
})

describe('an export and import round trip', () => {
  it('brings back the embedded images and every upload record as it was', async () => {
    const before = await uploadRows()
    const archive = await exportArchive()

    // A new server: nothing on disk, and the import replaces the database
    await emptyUploadsDirectory()
    const { status, body } = await importArchive(archive)

    expect(status).toBe(200)
    expect(body.files.rejectedFiles).toEqual([])
    expect((await readdir(uploads.root)).sort()).toEqual([...RECORDED].sort())
    for (const name of RECORDED) {
      expect(await readFile(join(uploads.root, name))).toEqual(bytesOf(name))
    }
    // Who uploaded each file, for which project, and when
    expect(await uploadRows()).toEqual(before)
  })

  it('keeps who may read each file', async () => {
    const archive = await exportArchive()
    await emptyUploadsDirectory()
    await importArchive(archive)

    for (const name of [ATTACHED, EMBEDDED, IN_COMMENT, UNREFERENCED]) {
      expect(await canReadUpload(viewer(MEMBER), name)).toBe(true)
      expect(await canReadUpload(viewer(OUTSIDER), name)).toBe(false)
    }
    // Uploaded without a project: still only its uploader's
    expect(await canReadUpload(viewer(MEMBER), PRIVATE)).toBe(true)
    expect(await canReadUpload(viewer(OUTSIDER), PRIVATE)).toBe(false)
    // A file without a record stays without one: mentioning it in a
    // description does not hand it to the project
    expect(await canReadUpload(viewer(MEMBER), NO_ROW)).toBe(false)
    expect(await db.upload.findUnique({ where: { path: NO_ROW } })).toBeNull()
  })

  it('reports the embedded files it restored', async () => {
    const archive = await exportArchive()
    await emptyUploadsDirectory()
    const { body } = await importArchive(archive)

    expect(body.files).toMatchObject({
      attachmentsRestored: 1,
      attachmentsMissing: 0,
      uploadsRestored: RECORDED.length - 1,
      uploadsMissing: 0,
    })
  })

  it('reports an embedded file the archive does not hold as missing', async () => {
    await rm(join(uploads.root, EMBEDDED))
    const archive = await exportArchive()
    await emptyUploadsDirectory()
    const { body } = await importArchive(archive)

    expect(body.files.uploadsMissing).toBe(1)
    expect(body.files.missingFiles).toEqual([`/uploads/${EMBEDDED}`])
    // Its record is restored all the same: the file can be put back by hand
    expect(await canReadUpload(viewer(MEMBER), EMBEDDED)).toBe(true)
  })
})
