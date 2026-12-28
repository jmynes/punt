/**
 * A ticket created with files (PUNT-470 #6): real test database, real
 * permission checks, the real upload route; only the session is mocked, and
 * files go to an in-memory storage.
 *
 * The create dialog uploads the chosen files while it is open and used to
 * create the ticket without them. POST /tickets now takes the uploads and
 * attaches them in the transaction that creates the ticket: the ticket has
 * its files, or there is no ticket.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type FixtureUser, jsonRequest, memberProject } from '@/__tests__/utils/member-project'
import { db } from '@/lib/db'
import { FilesystemStorage, InMemoryStorage } from '@/lib/file-storage'
import { getSystemSettings } from '@/lib/system-settings'
import { setFileStorage } from '@/lib/upload-storage'

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))

const session = vi.hoisted(() => ({ user: null as FixtureUser | null }))

vi.mock('@/lib/auth-helpers', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/auth-helpers')>()
  return {
    ...original,
    requireAuth: vi.fn(async () => {
      if (!session.user) throw new Error('Unauthorized')
      return { ...session.user, email: null, avatar: null, isActive: true }
    }),
  }
})

// Detection is real. Under jsdom the global Uint8Array is not the one Buffer
// extends and file-type accepts nothing else, so it gets a copy it recognises.
vi.mock('file-type', async (importOriginal) => {
  const actual = await importOriginal<typeof import('file-type')>()
  return {
    ...actual,
    fileTypeFromBuffer: (input: Uint8Array) => actual.fileTypeFromBuffer(new Uint8Array(input)),
  }
})

import { POST as UPLOAD } from '@/app/api/upload/route'
import { DELETE as TICKET_DELETE } from '../[ticketId]/route'
import { POST as BATCH } from '../batch/route'
import { POST as RESTORE } from '../restore/route'
import { POST as CREATE } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const fixture = memberProject('create-att', 'CRATT')
const { alice, mallory, key: KEY, todoColumnId } = fixture

/** A PNG file: the signature, an IHDR chunk and an IEND chunk. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)
const TEXT = Buffer.from('plain notes\n')

interface UploadedFile {
  filename: string
  originalName: string
  mimetype: string
  size: number
  url: string
}

/** Upload one file through POST /api/upload, as the current user. */
async function upload(name: string, type: string, content: Buffer): Promise<UploadedFile> {
  // jsdom mangles File metadata during the Request -> formData() round trip,
  // so the parsed form is supplied directly
  const request = new Request('http://localhost/api/upload', { method: 'POST' })
  vi.spyOn(request, 'formData').mockResolvedValue({
    getAll: (field: string) =>
      field === 'files'
        ? [
            {
              name,
              type,
              size: content.length,
              arrayBuffer: async () =>
                content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength),
            },
          ]
        : [],
  } as unknown as FormData)
  const response = await UPLOAD(request)
  const body = await response.json()
  expect(response.status, JSON.stringify(body)).toBe(200)
  return body.files[0]
}

/** What the create dialog sends of an upload. */
const asSent = (file: UploadedFile) => ({
  filename: file.filename,
  originalName: file.originalName,
  mimeType: file.mimetype,
  size: file.size,
  url: file.url,
})

async function create(body: Record<string, unknown>) {
  const response = await CREATE(
    jsonRequest({ title: 'With files', columnId: todoColumnId, ...body }),
    { params: Promise.resolve({ projectId: KEY }) },
  )
  return { status: response.status, body: await response.json() }
}

const ticketCount = () => db.ticket.count({ where: { projectId: fixture.projectId } })
const rowsOf = (ticketId: string) =>
  db.attachment.findMany({ where: { ticketId }, orderBy: { filename: 'asc' } })

beforeEach(async () => {
  setFileStorage(new InMemoryStorage())
  await fixture.seed()
  session.user = mallory
})

afterEach(() => {
  setFileStorage(new FilesystemStorage())
  vi.restoreAllMocks()
})

afterAll(async () => {
  await fixture.cleanup()
})

describe('a ticket created with files', () => {
  it('has them attached when it is created, and answers with them', async () => {
    const image = await upload('diagram.png', 'image/png', PNG)
    const notes = await upload('notes.txt', 'text/plain', TEXT)

    const { status, body } = await create({ attachments: [asSent(image), asSent(notes)] })

    expect(status, JSON.stringify(body)).toBe(201)
    const rows = await rowsOf(body.id)
    expect(rows.map((row) => row.url).sort()).toEqual([image.url, notes.url].sort())
    // Shown under the names the user's files had
    expect(rows.map((row) => row.filename)).toEqual(['diagram.png', 'notes.txt'])
    // What is recorded comes from the stored file, as when attaching later
    expect(rows.find((row) => row.url === image.url)).toMatchObject({
      url: `/uploads/${image.filename}`,
      mimeType: 'image/png',
      size: PNG.length,
      uploaderId: mallory.id,
    })
    expect(body.attachments.map((a: { id: string }) => a.id).sort()).toEqual(
      rows.map((row) => row.id).sort(),
    )
    expect(body._count.attachments).toBe(2)
  })

  it('is created as before when no files are sent', async () => {
    const { status, body } = await create({})

    expect(status).toBe(201)
    expect(await rowsOf(body.id)).toEqual([])
  })

  it('is not created when one of the files is not an upload: no ticket, nothing attached', async () => {
    const image = await upload('diagram.png', 'image/png', PNG)
    const before = await ticketCount()

    const { status, body } = await create({
      attachments: [asSent(image), { filename: 'never-uploaded.png' }],
    })

    expect(status).toBe(400)
    expect(body.error).toBe('never-uploaded.png is not an uploaded file')
    expect(await ticketCount()).toBe(before)
    expect(await db.attachment.count({ where: { url: image.url } })).toBe(0)
    // The upload is still there for the next try
    expect((await create({ attachments: [asSent(image)] })).status).toBe(201)
  })

  it("is not created with a file that is another ticket's attachment, and keeps its number free", async () => {
    const image = await upload('diagram.png', 'image/png', PNG)
    const first = await create({ attachments: [asSent(image)] })
    const before = await ticketCount()

    const second = await create({ title: 'Second', attachments: [asSent(image)] })

    // Refused inside the transaction: the ticket that was inserted is gone again
    expect(second.status).toBe(400)
    expect(second.body.error).toBe(`${image.filename} is already attached to a ticket`)
    expect(await ticketCount()).toBe(before)
    expect((await rowsOf(first.body.id)).map((row) => row.url)).toEqual([image.url])
    const next = await create({ title: 'Third' })
    expect(next.body.number).toBe(first.body.number + 1)
  })

  it('is not created with more files than a ticket may hold', async () => {
    const { maxAttachmentsPerTicket } = await getSystemSettings()
    const files = []
    for (let i = 0; i <= maxAttachmentsPerTicket; i++) {
      files.push(asSent(await upload(`notes-${i}.txt`, 'text/plain', TEXT)))
    }
    const before = await ticketCount()

    const { status } = await create({ attachments: files })

    expect(status).toBe(400)
    expect(await ticketCount()).toBe(before)
    expect(await db.attachment.count({ where: { url: files[0].url } })).toBe(0)
  })

  it('takes nothing about a file from the request but its name', async () => {
    const notes = await upload('notes.txt', 'text/plain', TEXT)

    const elsewhere = await create({
      attachments: [{ ...asSent(notes), url: 'https://example.com/evil.html' }],
    })
    const { body } = await create({
      attachments: [{ filename: notes.filename, mimeType: 'text/html', size: 1 }],
    })

    expect(elsewhere.status).toBe(400)
    expect(await rowsOf(body.id)).toEqual([
      expect.objectContaining({ url: `/uploads/${notes.filename}`, size: TEXT.length }),
    ])
    expect((await rowsOf(body.id))[0].mimeType).not.toBe('text/html')
  })

  it("asks for the right to edit the ticket, as attaching later does: not on somebody else's", async () => {
    // A member may create a ticket in another's name (its reporter), and may
    // edit only her own: she cannot attach files to that one afterwards
    const image = await upload('diagram.png', 'image/png', PNG)
    const before = await ticketCount()

    const refused = await create({ reporterId: alice.id, attachments: [asSent(image)] })

    expect(refused.status).toBe(403)
    expect(await ticketCount()).toBe(before)
    expect(await db.attachment.count({ where: { url: image.url } })).toBe(0)

    // Without files that create is hers to make, and her own ticket takes the file
    expect((await create({ reporterId: alice.id })).status).toBe(201)
    expect((await create({ attachments: [asSent(image)] })).status).toBe(201)
  })

  it('undo of the create takes the files with the ticket, and redo brings both back', async () => {
    const image = await upload('diagram.png', 'image/png', PNG)
    const { body: ticket } = await create({ attachments: [asSent(image)] })
    const [attached] = await rowsOf(ticket.id)

    // Undo of a create deletes the ticket (restore-tickets.ts)
    const deleted = await TICKET_DELETE(jsonRequest(undefined, 'DELETE'), {
      params: Promise.resolve({ projectId: KEY, ticketId: ticket.id }),
    })
    const { undoToken } = await deleted.json()
    expect(deleted.status).toBe(200)
    expect(await rowsOf(ticket.id)).toEqual([])

    // Redo restores it from the delete's token: the same attachment row
    const restored = await RESTORE(jsonRequest({ undoTokens: [undoToken] }), {
      params: Promise.resolve({ projectId: KEY }),
    })
    expect(restored.status).toBe(200)
    expect(await rowsOf(ticket.id)).toEqual([attached])
  })
})

describe('the batch create (paste) takes no files', () => {
  it('refuses a ticket with attachments instead of creating it without them', async () => {
    const image = await upload('diagram.png', 'image/png', PNG)
    const before = await ticketCount()

    const response = await BATCH(
      jsonRequest({
        tickets: [{ title: 'Copy', columnId: todoColumnId, attachments: [asSent(image)] }],
      }),
      { params: Promise.resolve({ projectId: KEY }) },
    )

    expect(response.status).toBe(400)
    expect(await ticketCount()).toBe(before)
  })
})
