/**
 * Attaching files to a ticket (real test database, real permission checks and
 * the real upload route; only the session is mocked, and files go to an
 * in-memory storage).
 *
 * An attachment is a file the server stored: POST /api/upload stores it and
 * names it, and POST .../attachments links that stored file to a ticket. The
 * tests send what an ordinary member could send instead (an address of her
 * own choosing, a path out of the uploads directory, a size and type that are
 * not the file's) and check that none of it reaches the database, while the
 * requests the web client and the MCP server really make still work.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type FixtureUser, jsonRequest, memberProject } from '@/__tests__/utils/member-project'
import { db } from '@/lib/db'
import { FilesystemStorage, InMemoryStorage } from '@/lib/file-storage'
import { servedMediaType } from '@/lib/serve-upload'
import { storedUploadName } from '@/lib/stored-uploads'
import { getFileStorage, setFileStorage } from '@/lib/upload-storage'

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
import { GET, POST } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const fixture = memberProject('att-trust', 'ATTTR')
const { alice, mallory, key: KEY } = fixture

/** A PNG file: the signature, an IHDR chunk and an IEND chunk. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)
const TEXT = Buffer.from('plain notes\n')

interface UploadedFile {
  id: string
  filename: string
  originalName: string
  mimetype: string
  size: number
  url: string
  category: string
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

/** What the web client and the MCP server send after an upload. */
const asSent = (file: UploadedFile) => ({
  filename: file.filename,
  originalName: file.originalName,
  mimeType: file.mimetype,
  size: file.size,
  url: file.url,
})

async function attach(ticketId: string, attachments: unknown[]) {
  const response = await POST(jsonRequest({ attachments }), {
    params: Promise.resolve({ projectId: KEY, ticketId }),
  })
  return { status: response.status, body: await response.json() }
}

const rowsOf = (ticketId: string) =>
  db.attachment.findMany({ where: { ticketId }, orderBy: { createdAt: 'asc' } })

let alicesTicket: string
let mallorysTicket: string

beforeEach(async () => {
  setFileStorage(new InMemoryStorage())
  await fixture.seed()
  alicesTicket = await fixture.ticket('alices', 1, alice)
  mallorysTicket = await fixture.ticket('mallorys', 2, mallory)
  session.user = mallory
})

afterEach(() => {
  setFileStorage(new FilesystemStorage())
  vi.restoreAllMocks()
})

afterAll(async () => {
  await fixture.cleanup()
})

describe('an attachment is a file the server stored', () => {
  it('attaches an uploaded file, as the web client and the MCP server send it', async () => {
    const file = await upload('diagram.png', 'image/png', PNG)

    const { status, body } = await attach(mallorysTicket, [asSent(file)])

    expect(status).toBe(201)
    expect(body).toHaveLength(1)
    expect(await rowsOf(mallorysTicket)).toEqual([
      expect.objectContaining({
        id: body[0].id,
        // Shown under the name the user gave it, found under the stored one
        filename: 'diagram.png',
        url: `/uploads/${file.filename}`,
        mimeType: 'image/png',
        size: PNG.length,
        uploaderId: mallory.id,
      }),
    ])
  })

  it('attaches several uploaded files with one request, in the order given', async () => {
    const image = await upload('diagram.png', 'image/png', PNG)
    const notes = await upload('notes.txt', 'text/plain', TEXT)

    const { status, body } = await attach(mallorysTicket, [asSent(image), asSent(notes)])

    expect(status).toBe(201)
    expect(body.map((a: { url: string }) => a.url)).toEqual([image.url, notes.url])
    expect(body.map((a: { mimeType: string }) => a.mimeType)).toEqual(['image/png', 'text/plain'])
  })

  it('needs nothing but the name the upload answered with', async () => {
    const file = await upload('notes.txt', 'text/plain', TEXT)

    const { status } = await attach(mallorysTicket, [{ filename: file.filename }])

    expect(status).toBe(201)
    expect(await rowsOf(mallorysTicket)).toEqual([
      expect.objectContaining({ url: file.url, mimeType: 'text/plain', size: TEXT.length }),
    ])
  })

  it('takes the size and the type from the stored file, not from the request', async () => {
    const file = await upload('diagram.png', 'image/png', PNG)

    const { status } = await attach(mallorysTicket, [
      { ...asSent(file), mimeType: 'application/pdf', size: 3, originalName: 'contract.pdf' },
    ])

    expect(status).toBe(201)
    expect(await rowsOf(mallorysTicket)).toEqual([
      expect.objectContaining({
        // The name is only shown, and may not pass the picture off as a PDF
        filename: 'contract.pdf.png',
        url: file.url,
        mimeType: 'image/png',
        size: PNG.length,
      }),
    ])
  })

  it('is listed under the stored name when the request gives no other', async () => {
    const file = await upload('notes.txt', 'text/plain', TEXT)

    await attach(mallorysTicket, [{ filename: file.filename }])

    expect(await rowsOf(mallorysTicket)).toEqual([
      expect.objectContaining({ filename: file.filename, url: file.url }),
    ])
  })

  it.each([
    ['a path out of the uploads directory', '../../../.env', 'env.png'],
    ['the name of another stored file', 'OTHER', 'OTHER'],
    ['an address', 'https://files.example.com/invoice.pdf', 'invoice.pdf.png'],
    [
      'a page with a script',
      '<img src=x onerror=alert(1)>.html',
      '<img src=x onerror=alert(1)>.html.png',
    ],
    ['a program behind a reversed extension', 'holiday\u202Egnp.exe', 'holidaygnp.exe.png'],
    ['a name with a NUL and a line break', 'dia\u0000gram\r\n.png', 'diagram.png'],
    ['a name of 10,000 characters', `${'x'.repeat(10_000)}.png`, `${'x'.repeat(251)}.png`],
  ])(
    'a display name cannot change which file is attached or its type: %s',
    async (_n, forged, shown) => {
      const file = await upload('diagram.png', 'image/png', PNG)
      const other = await upload('notes.txt', 'text/plain', TEXT)
      const originalName = forged === 'OTHER' ? other.filename : forged

      const { status, body } = await attach(mallorysTicket, [{ ...asSent(file), originalName }])

      expect(status).toBe(201)
      const rows = await rowsOf(mallorysTicket)
      expect(rows).toHaveLength(1)
      // The file that was named by its stored name, served as what it is
      expect(rows[0]).toMatchObject({ url: file.url, mimeType: 'image/png', size: PNG.length })
      expect(servedMediaType(storedUploadName(rows[0].url) ?? '')).toBe('image/png')
      // The name is text to show: no path, nothing invisible, bounded
      expect(rows[0].filename).toBe(forged === 'OTHER' ? `${other.filename}.png` : shown)
      expect(rows[0].filename).not.toMatch(/[\\/\p{Cc}\u202E]/u)
      expect(body[0].filename).toBe(rows[0].filename)
      // The other stored file is still free to be attached: the name did not claim it
      expect((await attach(mallorysTicket, [asSent(other)])).status).toBe(201)
    },
  )

  it.each([
    ['an address on another site', 'https://files.example.com/invoice.pdf'],
    ['an address without a scheme', '//files.example.com/invoice.pdf'],
    ['a script address', 'javascript:alert(1)'],
    ['a page of the app', '/api/admin/database/export'],
  ])('refuses %s as the file', async (_name, url) => {
    const file = await upload('diagram.png', 'image/png', PNG)

    const forged = await attach(mallorysTicket, [{ ...asSent(file), url }])
    const urlOnly = await attach(mallorysTicket, [
      {
        filename: 'invoice.pdf',
        originalName: 'invoice.pdf',
        mimeType: 'application/pdf',
        size: 1024,
        url,
      },
    ])

    expect(forged.status).toBe(400)
    expect(urlOnly.status).toBe(400)
    expect(await rowsOf(mallorysTicket)).toEqual([])
  })

  it.each([
    ['a path above the uploads directory', '../../../etc/passwd'],
    ['a path above it that comes back', '../uploads/../../.env'],
    ['an absolute path', '/etc/passwd'],
    ['a path with a backslash', '..\\..\\.env'],
    ['a file in a folder of the uploads directory', 'avatars/someone.webp'],
    ['a hidden file', '.gitkeep'],
    ['the uploads directory itself', '.'],
    ['a name with a NUL in it', 'diagram.png\0.txt'],
  ])('refuses %s', async (_name, filename) => {
    // Something is there to find if the name were followed
    const storage = getFileStorage()
    const stray = storage.join(process.cwd(), 'public', 'uploads', filename)
    await storage.writeFile(stray, TEXT)

    const rest = { originalName: 'notes.txt', mimeType: 'text/plain', size: TEXT.length }
    const byName = await attach(mallorysTicket, [
      { ...rest, filename, url: `/uploads/${filename}` },
    ])
    const byUrl = await attach(mallorysTicket, [
      { ...rest, filename: 'notes.txt', url: `/uploads/${filename}` },
    ])

    expect(byName.status).toBe(400)
    expect(byUrl.status).toBe(400)
    expect(await rowsOf(mallorysTicket)).toEqual([])
  })

  it('refuses a file that was never uploaded', async () => {
    const { status, body } = await attach(mallorysTicket, [
      {
        filename: 'report-1700000000000-abc123.pdf',
        originalName: 'report.pdf',
        mimeType: 'application/pdf',
        size: 2048,
        url: '/uploads/report-1700000000000-abc123.pdf',
      },
    ])

    expect(status).toBe(400)
    expect(body.error).toBe('report-1700000000000-abc123.pdf is not an uploaded file')
    expect(await rowsOf(mallorysTicket)).toEqual([])
  })

  it("refuses a file that is another ticket's attachment", async () => {
    session.user = alice
    const file = await upload('contract.png', 'image/png', PNG)
    expect((await attach(alicesTicket, [asSent(file)])).status).toBe(201)

    session.user = mallory
    const { status, body } = await attach(mallorysTicket, [asSent(file)])

    expect(status).toBe(400)
    expect(body.error).toBe(`${file.filename} is already attached to a ticket`)
    expect(await rowsOf(mallorysTicket)).toEqual([])
    expect(await rowsOf(alicesTicket)).toHaveLength(1)
  })

  it('refuses the same file twice in one request, and attaches nothing of a request with a bad file', async () => {
    const file = await upload('diagram.png', 'image/png', PNG)
    const other = await upload('notes.txt', 'text/plain', TEXT)

    const twice = await attach(mallorysTicket, [asSent(file), asSent(file)])
    const mixed = await attach(mallorysTicket, [
      asSent(other),
      { ...asSent(file), url: 'https://files.example.com/x.png' },
    ])

    expect(twice.status).toBe(400)
    expect(mixed.status).toBe(400)
    expect(await rowsOf(mallorysTicket)).toEqual([])
  })

  it('attaches one file once when two requests arrive together', async () => {
    const file = await upload('diagram.png', 'image/png', PNG)

    const answers = await Promise.all([
      attach(mallorysTicket, [asSent(file)]),
      attach(mallorysTicket, [asSent(file)]),
    ])

    expect(answers.map((a) => a.status).sort()).toEqual([201, 400])
    expect(await rowsOf(mallorysTicket)).toHaveLength(1)
  })

  it('still lists what was attached before, whatever its address', async () => {
    // Rows from an import or from before this rule are left alone
    await db.attachment.create({
      data: {
        id: 'att-trust-legacy',
        ticketId: mallorysTicket,
        filename: 'legacy.pdf',
        mimeType: 'application/pdf',
        size: 10,
        url: 'https://files.example.com/legacy.pdf',
      },
    })

    const response = await GET(new Request('http://localhost/api'), {
      params: Promise.resolve({ projectId: KEY, ticketId: mallorysTicket }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([expect.objectContaining({ id: 'att-trust-legacy' })])
  })
})
