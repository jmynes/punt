import sharp from 'sharp'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const storage = vi.hoisted(() => ({ files: new Map<string, Buffer>() }))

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

// Keep uploads in memory: the route must never write to public/uploads in tests
vi.mock('@/lib/file-storage', () => ({
  FilesystemStorage: class {
    async ensureDirectoryExists() {}
    async writeFile(filepath: string, buffer: Buffer) {
      storage.files.set(filepath, buffer)
    }
    join(...paths: string[]) {
      return paths.join('/')
    }
  },
}))

import { db } from '@/lib/db'
import { POST } from '../avatar/route'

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
    storage.files.clear()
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
})
