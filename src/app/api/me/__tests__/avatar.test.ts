import path from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({
  db: {
    user: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
  },
}))

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'user-1', name: 'Test User' }),
}))

vi.mock('@/lib/demo/demo-config', () => ({
  isDemoMode: vi.fn().mockReturnValue(false),
}))

vi.mock('@/lib/events', () => ({
  projectEvents: { emitUserEvent: vi.fn() },
}))

import { ForbiddenError, UnauthorizedError } from '@/lib/api-errors'
import { requireAuth } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { FilesystemStorage, InMemoryStorage } from '@/lib/file-storage'
import { setFileStorage } from '@/lib/upload-storage'
import { DELETE, POST } from '../avatar/route'

// Keep uploads in memory: the route must never write to public/uploads in tests
const storage = new InMemoryStorage()

// biome-ignore lint/suspicious/noExplicitAny: partial mock for testing
const mockDb = vi.mocked(db) as any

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
function avatarRequest(content: Buffer, declaredType: string) {
  const file = {
    name: 'avatar',
    type: declaredType,
    size: content.length,
    arrayBuffer: async () =>
      content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength),
  }
  const request = new Request('http://localhost/api/me/avatar', { method: 'POST' })
  vi.spyOn(request, 'formData').mockResolvedValue({
    get: (field: string) => (field === 'avatar' ? file : null),
  } as unknown as FormData)
  return request
}

async function upload(content: Buffer, declaredType: string) {
  const response = await POST(avatarRequest(content, declaredType))
  return { status: response.status, body: await response.json() }
}

describe('POST /api/me/avatar', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    storage.clear()
    setFileStorage(storage)
    mockDb.user.findUnique.mockResolvedValue({ avatar: null })
    mockDb.user.update.mockImplementation(async ({ data }: { data: { avatar: string } }) => ({
      id: 'user-1',
      avatar: data.avatar,
    }))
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
      expect(body.avatar).toMatch(/^\/uploads\/avatars\/avatar-user-1-\d+\.webp$/)
      expect(storage.files.size).toBe(1)
      const [stored] = [...storage.files.values()]
      expect((await sharp(stored).metadata()).format).toBe('webp')
    })
  })

  describe('content that does not match an allowed image format', () => {
    it.each([
      ['SVG labelled image/png', SVG, 'image/png'],
      ['SVG with an XML prolog labelled image/png', `<?xml version="1.0"?>${SVG}`, 'image/png'],
      ['SVG labelled image/jpeg', SVG, 'image/jpeg'],
      ['SVG labelled image/webp', SVG, 'image/webp'],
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
      expect(mockDb.user.update).not.toHaveBeenCalled()
    })

    it('rejects a TIFF labelled image/png (a format sharp can decode but avatars do not allow)', async () => {
      const { status } = await upload(await rasterImage().tiff().toBuffer(), 'image/png')

      expect(status).toBe(400)
      expect(storage.files.size).toBe(0)
    })

    it('still rejects a declared image/svg+xml upload', async () => {
      const { status, body } = await upload(Buffer.from(SVG), 'image/svg+xml')

      expect(status).toBe(400)
      expect(body.error).toContain('Invalid file type')
      expect(storage.files.size).toBe(0)
    })
  })

  // The file is written before the user row is updated. Neither step may
  // leave a file behind that no row points to, or take away the file the row
  // still points to.
  describe('the avatar file and the user row change together', () => {
    const OLD_URL = '/uploads/avatars/avatar-user-1-1.webp'
    // As removeAvatarFile() names it: the resolved path below public/
    const oldPath = () => path.resolve(storage.join(process.cwd(), 'public', OLD_URL))

    beforeEach(() => {
      mockDb.user.findUnique.mockResolvedValue({ avatar: OLD_URL })
      storage.files.set(oldPath(), Buffer.from('old avatar'))
    })

    it('removes the old file once the row points to the new one', async () => {
      const { status, body } = await upload(await rasterImage().png().toBuffer(), 'image/png')

      expect(status).toBe(200)
      expect(storage.hasFile(oldPath())).toBe(false)
      expect([...storage.files.keys()]).toEqual([
        storage.join(process.cwd(), 'public', 'uploads', 'avatars', body.avatar.split('/').pop()),
      ])
    })

    it('removes the new file, and keeps the old one, when the row cannot be updated', async () => {
      mockDb.user.update.mockRejectedValue(new Error('connection lost'))

      const { status } = await upload(await rasterImage().png().toBuffer(), 'image/png')

      expect(status).toBe(500)
      expect([...storage.files.keys()]).toEqual([oldPath()])
    })

    it('removes the new file when the user was deleted meanwhile', async () => {
      mockDb.user.update.mockRejectedValue(Object.assign(new Error('gone'), { code: 'P2025' }))

      const { status } = await upload(await rasterImage().png().toBuffer(), 'image/png')

      expect(status).toBe(404)
      expect([...storage.files.keys()]).toEqual([oldPath()])
    })

    it('never deletes outside the avatars directory', async () => {
      const elsewhere = storage.join(process.cwd(), 'public', 'uploads', 'secret.txt')
      storage.files.set(elsewhere, Buffer.from('keep'))
      mockDb.user.findUnique.mockResolvedValue({ avatar: '/uploads/avatars/../secret.txt' })

      const { status } = await upload(await rasterImage().png().toBuffer(), 'image/png')

      expect(status).toBe(200)
      expect(storage.hasFile(elsewhere)).toBe(true)
    })
  })

  afterAll(() => {
    setFileStorage(new FilesystemStorage())
  })
})

describe('/api/me/avatar: errors', () => {
  it.each([
    [401, new UnauthorizedError()],
    [403, new ForbiddenError('This account is disabled')],
  ])('answers %i for the error of that status', async (status, error) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const handler of [POST, DELETE]) {
      vi.mocked(requireAuth).mockRejectedValueOnce(error)
      const response = await handler(new Request('http://localhost/api/me/avatar'))
      expect(response.status).toBe(status)
    }
  })
})
