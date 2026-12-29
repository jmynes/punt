/**
 * Where an imported backup may write files (real import handler and test
 * database; the session, the password confirmation and the disk are stand-ins).
 *
 * A backup names the files it carries by URL: attachments as
 * `/uploads/<name>`, avatars as `/uploads/avatars/<name>`. The URLs come from
 * the backup, so they are checked like a request: a file is restored only to
 * the uploads directory itself (or its avatars folder), under a name the
 * upload routes could have given it. Any other entry is skipped and reported.
 */

import JSZip from 'jszip'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { exportDatabase } from '@/lib/database-export'
import { db } from '@/lib/db'
import { InMemoryStorage } from '@/lib/file-storage'
import { EXPORT_VERSION } from '@/lib/schemas/database-export'
import { getUploadRoot } from '@/lib/serve-upload'
import { getFileStorage, setFileStorage } from '@/lib/upload-storage'

const ADMIN = 'imp-admin'

/** Writes that bypass the file storage would land here instead of on disk. */
const disk = vi.hoisted(() => ({ written: [] as string[] }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  const writeFile = vi.fn(async (path: unknown) => {
    disk.written.push(String(path))
  })
  const mkdir = vi.fn(async () => undefined)
  return { ...original, default: { ...original, writeFile, mkdir }, writeFile, mkdir }
})
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => ({ user: { id: ADMIN } })) }))
// The password confirmation is not what is tested here
vi.mock('@/lib/reauth', () => ({ requireReauth: vi.fn(async () => null) }))

import { POST as importBackup } from '../route'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const PROJECT = { id: 'imp-project', key: 'IMPF', column: 'imp-col' }
const TICKET = 'imp-ticket'

const GOOD_ATTACHMENT = '/uploads/report-1700000004001-aaaaaa.pdf'
const GOOD_AVATAR = '/uploads/avatars/imp-admin-1700000004002.webp'

/** URLs of attachments that must not be written anywhere. */
const BAD_ATTACHMENTS: Array<[string, string]> = [
  ['a parent directory', '/uploads/../../outside.txt'],
  ['a file outside the uploads directory', '/robots.txt'],
  ['an absolute path', '//etc/cron.d/job'],
  ['a subfolder', '/uploads/sub/folder.png'],
  ["someone's avatar", '/uploads/avatars/victim.webp'],
  ['a hidden file', '/uploads/.htaccess'],
  ['an over-long name', `/uploads/${'a'.repeat(300)}.png`],
  ['a name with a backslash', '/uploads/..\\..\\evil.png'],
  ['another site', 'https://files.example/elsewhere.png'],
]

/** URLs of avatars that must not be written anywhere. */
const BAD_AVATARS: Array<[string, string]> = [
  ['a parent directory', '/uploads/avatars/../../outside.webp'],
  ['a subfolder', '/uploads/avatars/sub/face.webp'],
  ['an attachment', '/uploads/report-1700000004009-zzzzzz.pdf'],
  ['a file outside the uploads directory', '/favicon.ico'],
  ['an over-long name', `/uploads/avatars/${'b'.repeat(300)}.webp`],
]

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

const realStorage = getFileStorage()
let storage: InMemoryStorage

beforeEach(async () => {
  await wipe()
  disk.written.length = 0
  storage = new InMemoryStorage()
  setFileStorage(storage)
  await db.user.create({
    data: { id: ADMIN, username: ADMIN, name: 'Admin', passwordHash: 'x', isSystemAdmin: true },
  })
  await db.project.create({ data: { id: PROJECT.id, name: 'Import', key: PROJECT.key } })
  await db.column.create({
    data: { id: PROJECT.column, name: 'To Do', order: 0, projectId: PROJECT.id },
  })
  await db.ticket.create({
    data: {
      id: TICKET,
      number: 1,
      title: 'With files',
      order: 0,
      projectId: PROJECT.id,
      columnId: PROJECT.column,
      creatorId: ADMIN,
    },
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => setFileStorage(realStorage))
afterAll(wipe)

/**
 * A backup of the current database whose attachment rows and avatars point
 * at `attachmentUrls` and `avatarUrl`, with a file in the archive for each.
 */
async function backupWith(attachmentUrls: string[], avatarUrl: string | null) {
  const data = await exportDatabase()
  data.attachments = attachmentUrls.map((url, index) => ({
    id: `imp-attachment-${index}`,
    filename: `file-${index}`,
    mimeType: 'application/octet-stream',
    size: 4,
    url,
    createdAt: new Date().toISOString(),
    ticketId: TICKET,
    uploaderId: ADMIN,
  }))
  data.users = data.users.map((user) => ({ ...user, avatar: avatarUrl }))

  const zip = new JSZip()
  zip.file(
    'backup.json',
    JSON.stringify({
      version: EXPORT_VERSION,
      exportedAt: new Date().toISOString(),
      exportedBy: ADMIN,
      encrypted: false,
      options: { includeAttachments: true, includeAvatars: true },
      data,
    }),
  )
  for (const url of [...attachmentUrls, ...(avatarUrl ? [avatarUrl] : [])]) {
    zip.file(`files${url}`, Buffer.from('data'), { createFolders: false })
  }
  return zip.generateAsync({ type: 'nodebuffer' })
}

async function runImport(archive: Buffer) {
  const response = await importBackup(
    new Request('http://localhost/api/admin/database/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: archive.toString('base64'),
        confirmPassword: 'not-checked-here',
        confirmText: 'REPLACE ALL DATA',
      }),
    }),
  )
  return { status: response.status, body: await response.json() }
}

/** Every path anything was written to, through the storage or around it. */
const writtenPaths = () => [...storage.files.keys(), ...disk.written].sort()

const inUploads = (...segments: string[]) => [getUploadRoot(), ...segments].join('/')

describe('importing a backup with files', () => {
  it('restores attachments and avatars to the uploads directory', async () => {
    const { status, body } = await runImport(await backupWith([GOOD_ATTACHMENT], GOOD_AVATAR))

    expect(status).toBe(200)
    expect(body.files).toMatchObject({
      attachmentsRestored: 1,
      avatarsRestored: 1,
      rejectedFiles: [],
    })
    expect(writtenPaths()).toEqual(
      [
        inUploads('report-1700000004001-aaaaaa.pdf'),
        inUploads('avatars', 'imp-admin-1700000004002.webp'),
      ].sort(),
    )
  })

  it.each(BAD_ATTACHMENTS)('does not write an attachment that names %s', async (_name, url) => {
    const { status, body } = await runImport(await backupWith([GOOD_ATTACHMENT, url], null))

    // The import succeeds; the entry is skipped and reported
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.files.rejectedFiles).toEqual([url])
    expect(body.files.attachmentsRestored).toBe(1)
    expect(writtenPaths()).toEqual([inUploads('report-1700000004001-aaaaaa.pdf')])
  })

  it.each(BAD_AVATARS)('does not write an avatar that names %s', async (_name, url) => {
    const { status, body } = await runImport(await backupWith([], url))

    expect(status).toBe(200)
    expect(body.files.rejectedFiles).toEqual([url])
    expect(body.files.avatarsRestored).toBe(0)
    expect(writtenPaths()).toEqual([])
  })

  it('writes nothing outside the uploads directory for all of them at once', async () => {
    const { status, body } = await runImport(
      await backupWith([GOOD_ATTACHMENT, ...BAD_ATTACHMENTS.map(([, url]) => url)], GOOD_AVATAR),
    )

    expect(status).toBe(200)
    expect(body.files.rejectedFiles).toHaveLength(BAD_ATTACHMENTS.length)
    for (const path of writtenPaths()) {
      expect(path.startsWith(`${getUploadRoot()}/`)).toBe(true)
      expect(path).not.toContain('..')
    }
    expect(writtenPaths()).toHaveLength(2)
  })
})
