import sharp from 'sharp'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({
  db: { systemSettings: { findUnique: vi.fn() } },
}))

vi.mock('@/lib/auth-helpers', () => ({
  requireSystemAdmin: vi.fn().mockResolvedValue({ id: 'admin-1', isSystemAdmin: true }),
}))

vi.mock('@/lib/system-settings', () => ({
  updateSystemSettingsRow: vi.fn().mockResolvedValue({}),
}))

vi.mock('@/lib/events', () => ({
  projectEvents: { emitBrandingEvent: vi.fn() },
}))

import { ForbiddenError, UnauthorizedError } from '@/lib/api-errors'
import { requireSystemAdmin } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { FilesystemStorage, InMemoryStorage } from '@/lib/file-storage'
import { updateSystemSettingsRow } from '@/lib/system-settings'
import { setFileStorage } from '@/lib/upload-storage'
import { DELETE, POST } from '../logo/route'

// Keep uploads in memory: the route must never write to public/uploads in tests
const storage = new InMemoryStorage()
setFileStorage(storage)
afterAll(() => setFileStorage(new FilesystemStorage()))

// biome-ignore lint/suspicious/noExplicitAny: partial mock for testing
const mockDb = vi.mocked(db) as any
const mockUpdateSettings = vi.mocked(updateSystemSettingsRow)

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#ff0000"/></svg>`

function rasterImage() {
  return sharp({
    create: { width: 32, height: 32, channels: 3, background: { r: 10, g: 120, b: 200 } },
  })
}

/**
 * Build an upload request. jsdom mangles File metadata during the
 * Request -> formData() round trip, so the parsed form is supplied directly.
 */
function logoRequest(content: Buffer, declaredType: string) {
  const file = {
    name: 'logo',
    type: declaredType,
    size: content.length,
    arrayBuffer: async () =>
      content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength),
  }
  const request = new Request('http://localhost/api/admin/settings/logo', { method: 'POST' })
  vi.spyOn(request, 'formData').mockResolvedValue({
    get: (field: string) => (field === 'logo' ? file : null),
  } as unknown as FormData)
  return request
}

async function upload(content: Buffer, declaredType: string) {
  const response = await POST(logoRequest(content, declaredType))
  return { status: response.status, body: await response.json() }
}

describe('POST /api/admin/settings/logo', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    storage.clear()
    mockDb.systemSettings.findUnique.mockResolvedValue({ logoUrl: null })
  })

  describe('real raster images', () => {
    it.each([
      ['PNG', 'image/png', () => rasterImage().png().toBuffer()],
      ['JPEG', 'image/jpeg', () => rasterImage().jpeg().toBuffer()],
      ['WebP', 'image/webp', () => rasterImage().webp().toBuffer()],
      ['GIF', 'image/gif', () => rasterImage().gif().toBuffer()],
    ])('accepts a %s and stores it re-encoded as WebP', async (_name, type, build) => {
      const { status, body } = await upload(await build(), type)

      expect(status).toBe(200)
      expect(body.logoUrl).toMatch(/^\/uploads\/branding\/logo-\d+\.webp$/)
      expect(storage.files.size).toBe(1)
      const [stored] = [...storage.files.values()]
      expect((await sharp(stored).metadata()).format).toBe('webp')
      expect(mockUpdateSettings).toHaveBeenCalledWith(
        expect.objectContaining({ logoUrl: body.logoUrl }),
      )
    })
  })

  describe('content that does not match an allowed raster format', () => {
    it.each([
      ['SVG labelled image/png', SVG, 'image/png'],
      ['SVG with an XML prolog labelled image/png', `<?xml version="1.0"?>${SVG}`, 'image/png'],
      ['SVG labelled image/jpeg', SVG, 'image/jpeg'],
      ['SVG labelled image/webp', SVG, 'image/webp'],
      ['SVG labelled image/gif', SVG, 'image/gif'],
      ['garbage labelled image/png', 'this is not an image at all', 'image/png'],
      ['empty content labelled image/png', '', 'image/png'],
      // Polyglots: a valid signature followed by SVG must reach that format's
      // own decoder (which fails), never the SVG rasteriser
      ['a GIF signature followed by SVG', `GIF89a${SVG}`, 'image/gif'],
      ['a WebP signature followed by SVG', `RIFF\0\0\0\0WEBP${SVG}`, 'image/webp'],
    ])('rejects %s with 400 and stores nothing', async (_name, content, type) => {
      const { status, body } = await upload(Buffer.from(content), type)

      expect(status).toBe(400)
      expect(body.error).toBeTruthy()
      expect(storage.files.size).toBe(0)
      expect(mockUpdateSettings).not.toHaveBeenCalled()
    })

    it('rejects a TIFF labelled image/png (a format sharp can decode but logos do not allow)', async () => {
      const { status } = await upload(await rasterImage().tiff().toBuffer(), 'image/png')

      expect(status).toBe(400)
      expect(storage.files.size).toBe(0)
      expect(mockUpdateSettings).not.toHaveBeenCalled()
    })

    it('answers before the settings are read or the upload directory is touched', async () => {
      await upload(Buffer.from(SVG), 'image/png')

      expect(mockDb.systemSettings.findUnique).not.toHaveBeenCalled()
    })
  })

  describe('declared SVG (stored as-is by design, PUNT-400)', () => {
    it('stores an SVG declared as image/svg+xml unchanged', async () => {
      const { status, body } = await upload(Buffer.from(SVG), 'image/svg+xml')

      expect(status).toBe(200)
      expect(body.logoUrl).toMatch(/^\/uploads\/branding\/logo-\d+\.svg$/)
      const [stored] = [...storage.files.values()]
      expect(stored.toString()).toBe(SVG)
    })
  })

  // The file is written before the settings row is updated. Neither step may
  // leave a file behind that the settings do not point to, or take away the
  // file they still point to.
  describe('the logo file and the settings change together', () => {
    const OLD_URL = '/uploads/branding/logo-1.webp'
    const oldPath = () => storage.join(process.cwd(), 'public', OLD_URL)

    beforeEach(() => {
      mockUpdateSettings.mockResolvedValue({} as never)
      mockDb.systemSettings.findUnique.mockResolvedValue({ logoUrl: OLD_URL })
      storage.files.set(oldPath(), Buffer.from('old logo'))
    })

    it('removes the old file once the settings point to the new one', async () => {
      const { status, body } = await upload(await rasterImage().png().toBuffer(), 'image/png')

      expect(status).toBe(200)
      expect(storage.hasFile(oldPath())).toBe(false)
      expect([...storage.files.keys()]).toEqual([
        storage.join(process.cwd(), 'public', 'uploads', 'branding', body.logoUrl.split('/').pop()),
      ])
    })

    it('removes the new file, and keeps the old one, when the settings cannot be updated', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      mockUpdateSettings.mockRejectedValue(new Error('connection lost'))

      const { status } = await upload(await rasterImage().png().toBuffer(), 'image/png')

      expect(status).toBe(500)
      expect([...storage.files.keys()]).toEqual([oldPath()])
    })

    it('DELETE removes the file once the settings no longer point to it', async () => {
      const response = await DELETE(new Request('http://localhost/api', { method: 'DELETE' }))

      expect(response.status).toBe(200)
      expect(mockUpdateSettings).toHaveBeenCalledWith(expect.objectContaining({ logoUrl: null }))
      expect(storage.files.size).toBe(0)
    })

    it('DELETE keeps the file when the settings cannot be updated', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      mockUpdateSettings.mockRejectedValue(new Error('connection lost'))

      const response = await DELETE(new Request('http://localhost/api', { method: 'DELETE' }))

      expect(response.status).toBe(500)
      expect([...storage.files.keys()]).toEqual([oldPath()])
    })
  })

  it('rejects a declared type that is not allowed', async () => {
    const { status, body } = await upload(Buffer.from('BM....'), 'image/bmp')

    expect(status).toBe(400)
    expect(body.error).toContain('Invalid file type')
    expect(storage.files.size).toBe(0)
  })
})

// The catch blocks go through handleApiError, so a failed auth check is
// answered with its own status rather than 500.
describe('logo routes when the caller is not a system admin', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    storage.clear()
  })

  it.each([
    ['no session or a bad API key', new UnauthorizedError(), 401, 'Unauthorized'],
    [
      'a user who is not a system admin',
      new ForbiddenError('Forbidden: System admin required'),
      403,
      'Forbidden: System admin required',
    ],
  ])('POST and DELETE answer %s with its status', async (_name, failure, status, error) => {
    vi.mocked(requireSystemAdmin).mockRejectedValue(failure)

    const upload = await POST(logoRequest(Buffer.from(SVG), 'image/svg+xml'))
    const removal = await DELETE(new Request('http://localhost/api', { method: 'DELETE' }))
    vi.mocked(requireSystemAdmin).mockResolvedValue({ id: 'admin-1', isSystemAdmin: true } as never)

    expect(upload.status).toBe(status)
    expect(await upload.json()).toEqual({ error })
    expect(removal.status).toBe(status)
    expect(storage.files.size).toBe(0)
    expect(mockUpdateSettings).not.toHaveBeenCalled()
  })
})
