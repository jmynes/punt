/**
 * A backup file that is not whole is refused as such, and nothing is changed
 * (real import, preview and first-run import handlers, test database; the
 * session and the password confirmation are stand-ins).
 *
 * A download that was cut short still starts like a ZIP archive. The import
 * used to let the archive reader's error through, and the admin was told
 * "Internal server error" for what is a bad file.
 */

import JSZip from 'jszip'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DAMAGED_BACKUP, EMPTY_BACKUP, endsWithZipDirectory } from '@/lib/database-import'
import { db } from '@/lib/db'
import { InMemoryStorage } from '@/lib/file-storage'
import { getFileStorage, setFileStorage } from '@/lib/upload-storage'

const ADMIN = 'dmg-admin'

vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => ({ user: { id: ADMIN } })) }))
// The password confirmation is not what is tested here
vi.mock('@/lib/reauth', () => ({ requireReauth: vi.fn(async () => null) }))

import { POST as setupImport } from '@/app/api/auth/setup/import/route'
import { POST as exportBackup } from '../export/route'
import { POST as importBackup } from '../import/route'
import { POST as previewBackup } from '../preview/route'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

async function wipe() {
  await db.attachment.deleteMany()
  await db.ticket.deleteMany()
  await db.column.deleteMany()
  await db.project.deleteMany()
  await db.user.deleteMany()
  await db.systemSettings.deleteMany()
}

const realStorage = getFileStorage()
let storage: InMemoryStorage
let consoleError: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  await wipe()
  storage = new InMemoryStorage()
  setFileStorage(storage)
  await db.user.create({
    data: { id: ADMIN, username: ADMIN, name: 'Admin', passwordHash: 'x', isSystemAdmin: true },
  })
  await db.project.create({ data: { id: 'dmg-project', name: 'Damaged', key: 'DMG' } })
  await db.column.create({
    data: { id: 'dmg-column', name: 'To Do', order: 0, projectId: 'dmg-project' },
  })
  for (const number of [1, 2, 3]) {
    await db.ticket.create({
      data: {
        id: `dmg-ticket-${number}`,
        number,
        title: `Ticket ${number} ${'with a long title '.repeat(20)}`,
        order: number - 1,
        projectId: 'dmg-project',
        columnId: 'dmg-column',
        attachments: {
          create: {
            filename: 'notes.txt',
            mimeType: 'text/plain',
            size: 5,
            url: `/uploads/notes-170000000700${number}-aaaaaa.txt`,
          },
        },
      },
    })
  }
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterAll(async () => {
  setFileStorage(realStorage)
  await wipe()
})

const post = (url: string, body: unknown) =>
  new Request(`http://localhost${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

/** A whole backup of the database as it is, as the export route writes it. */
async function wholeBackup(): Promise<Buffer> {
  const response = await exportBackup(
    post('/api/admin/database/export', {
      includeAttachments: true,
      confirmPassword: 'not-checked-here',
    }),
  )
  expect(response.status).toBe(200)
  const exported = await JSZip.loadAsync(Buffer.from(await response.arrayBuffer()))
  // The files of the attachments, which the in-memory disk does not have
  for (const number of [1, 2, 3]) {
    exported.file(`files/uploads/notes-170000000700${number}-aaaaaa.txt`, `notes ${number}`)
  }
  return exported.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

const state = async () => ({
  users: (await db.user.findMany({ select: { id: true } })).map((user) => user.id),
  tickets: (await db.ticket.findMany({ select: { id: true }, orderBy: { number: 'asc' } })).map(
    (ticket) => ticket.id,
  ),
  attachments: await db.attachment.count(),
  files: [...storage.files.keys()],
})

const importFile = async (file: Buffer) => {
  const response = await importBackup(
    post('/api/admin/database/import', {
      content: file.toString('base64'),
      confirmPassword: 'not-checked-here',
      confirmText: 'REPLACE ALL DATA',
    }),
  )
  return { status: response.status, body: await response.json() }
}

const previewFile = async (file: Buffer) => {
  const response = await previewBackup(
    post('/api/admin/database/preview', { content: file.toString('base64') }),
  )
  return { status: response.status, body: await response.json() }
}

/** Ways a ZIP backup arrives damaged, each from the whole file. */
const DAMAGED: Array<[string, (whole: Buffer) => Buffer]> = [
  ['only its first 400 bytes', (whole) => whole.subarray(0, 400)],
  ['all but its last 10 bytes', (whole) => whole.subarray(0, whole.length - 10)],
  ['only its first half', (whole) => whole.subarray(0, Math.floor(whole.length / 2))],
  ['nothing but the ZIP signature', (whole) => whole.subarray(0, 4)],
  [
    'other data after its end',
    (whole) => Buffer.concat([whole, Buffer.from('garbage '.repeat(40))]),
  ],
  [
    'a few changed bytes in the data',
    (whole) => {
      const damaged = Buffer.from(whole)
      for (let index = 60; index < 80; index++) damaged[index] ^= 0xff
      return damaged
    },
  ],
  [
    'a few changed bytes in an attached file',
    (whole) => {
      const damaged = Buffer.from(whole)
      // The data of an entry follows its name in the entry's own header
      const name = Buffer.from('files/uploads/notes-1700000007003-aaaaaa.txt')
      const position = whole.indexOf(name) + name.length + 2
      damaged[position] ^= 0xff
      return damaged
    },
  ],
]

describe('a damaged ZIP backup', () => {
  it.each(DAMAGED)('is refused by the import when it has %s', async (_name, damage) => {
    const whole = await wholeBackup()
    const before = await state()

    const { status, body } = await importFile(damage(whole))

    expect({ status, body }).toEqual({ status: 400, body: { error: DAMAGED_BACKUP } })
    expect(await state()).toEqual(before)
    // A bad file is not a server error: nothing is logged as one
    expect(consoleError).not.toHaveBeenCalled()
  })

  it.each(DAMAGED)('is refused by the preview when it has %s', async (_name, damage) => {
    const { status, body } = await previewFile(damage(await wholeBackup()))

    expect({ status, body }).toEqual({ status: 400, body: { error: DAMAGED_BACKUP } })
  })

  it('is refused by the first-run import, which then has nothing to show', async () => {
    const whole = await wholeBackup()
    await wipe()

    const response = await setupImport(
      post('/api/auth/setup/import', { content: whole.subarray(0, 400).toString('base64') }),
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: DAMAGED_BACKUP })
    expect(await db.user.count()).toBe(0)
  })

  it('is still imported when it is whole', async () => {
    const whole = await wholeBackup()

    expect((await previewFile(whole)).status).toBe(200)
    const { status, body } = await importFile(whole)

    expect(status).toBe(200)
    expect(body.counts.tickets).toBe(3)
    expect(body.files.attachmentsRestored).toBe(3)
  })

  it('is still imported when the archive has a comment after its directory', async () => {
    const zip = await JSZip.loadAsync(await wholeBackup())
    const commented = await zip.generateAsync({ type: 'nodebuffer', comment: 'made by a script' })

    expect((await importFile(commented)).status).toBe(200)
  })
})

describe('an empty backup file', () => {
  it('is refused by the import with a message that says so', async () => {
    const before = await state()

    const { status, body } = await importFile(Buffer.alloc(0))

    expect({ status, body }).toEqual({ status: 400, body: { error: EMPTY_BACKUP } })
    expect(await state()).toEqual(before)
  })

  it('is refused by the preview', async () => {
    expect(await previewFile(Buffer.alloc(0))).toEqual({
      status: 400,
      body: { error: EMPTY_BACKUP },
    })
  })
})

describe('endsWithZipDirectory', () => {
  it('accepts a whole archive, with or without a comment', async () => {
    const zip = new JSZip()
    zip.file('a.txt', 'a')
    expect(endsWithZipDirectory(await zip.generateAsync({ type: 'nodebuffer' }))).toBe(true)
    expect(
      endsWithZipDirectory(await zip.generateAsync({ type: 'nodebuffer', comment: 'PK note' })),
    ).toBe(true)
  })

  it('refuses a cut archive, trailing data and a buffer too short to hold the record', async () => {
    const zip = new JSZip()
    zip.file('a.txt', 'a')
    const whole = await zip.generateAsync({ type: 'nodebuffer' })
    expect(endsWithZipDirectory(whole.subarray(0, whole.length - 1))).toBe(false)
    expect(endsWithZipDirectory(Buffer.concat([whole, Buffer.from('x')]))).toBe(false)
    expect(endsWithZipDirectory(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBe(false)
    expect(endsWithZipDirectory(Buffer.alloc(0))).toBe(false)
  })
})
