import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { serveUpload } from '../serve-upload'

describe('serveUpload', () => {
  let sandbox: string
  let root: string

  beforeEach(async () => {
    sandbox = await mkdtemp(join(tmpdir(), 'punt-serve-upload-'))
    root = join(sandbox, 'uploads')
    await mkdir(join(root, 'avatars'), { recursive: true })
    await writeFile(join(root, 'photo.webp'), 'hello')
    await writeFile(join(root, 'avatars', 'avatar-1.webp'), 'nested')
    await writeFile(join(sandbox, 'secret.txt'), 'top secret')
  })

  afterEach(async () => {
    await rm(sandbox, { recursive: true, force: true })
  })

  function get(segments: string[], headers?: Record<string, string>) {
    return serveUpload(new Request('http://localhost/uploads/x', { headers }), segments, root)
  }

  function head(segments: string[]) {
    return serveUpload(
      new Request('http://localhost/uploads/x', { method: 'HEAD' }),
      segments,
      root,
    )
  }

  describe('serving files', () => {
    it('returns the file bytes with a content type matching the extension', async () => {
      const response = await get(['photo.webp'])

      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Type')).toBe('image/webp')
      expect(response.headers.get('Content-Length')).toBe('5')
      expect(await response.text()).toBe('hello')
    })

    it('serves files in subdirectories', async () => {
      const response = await get(['avatars', 'avatar-1.webp'])

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('nested')
    })

    it.each([
      ['a.jpg', 'image/jpeg'],
      ['a.jpeg', 'image/jpeg'],
      ['a.png', 'image/png'],
      ['a.gif', 'image/gif'],
      ['a.mp4', 'video/mp4'],
      ['a.webm', 'video/webm'],
      ['a.ogg', 'video/ogg'],
      ['a.mov', 'video/quicktime'],
      ['a.pdf', 'application/pdf'],
      ['a.doc', 'application/msword'],
      ['a.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['a.xls', 'application/vnd.ms-excel'],
      ['a.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
      ['a.txt', 'text/plain; charset=utf-8'],
      ['a.csv', 'text/csv; charset=utf-8'],
      ['A.PNG', 'image/png'],
    ])('serves %s as %s', async (name, contentType) => {
      await writeFile(join(root, name), 'x')

      const response = await get([name])

      expect(response.headers.get('Content-Type')).toBe(contentType)
    })

    it('serves files when the uploads directory is itself a symlink', async () => {
      // Deployments may link public/uploads to a persistent volume.
      const linkedRoot = join(sandbox, 'linked-uploads')
      await symlink(root, linkedRoot)

      const response = await serveUpload(
        new Request('http://localhost/uploads/x'),
        ['photo.webp'],
        linkedRoot,
      )

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('hello')
    })

    it('serves an empty file as an empty 200 response', async () => {
      await writeFile(join(root, 'empty.txt'), '')

      const response = await get(['empty.txt'])

      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Length')).toBe('0')
      expect(await response.text()).toBe('')
    })

    it('lets browsers cache files for a long time, privately', async () => {
      const response = await get(['photo.webp'])

      expect(response.headers.get('Cache-Control')).toBe('private, max-age=31536000, immutable')
    })

    it('has a restricted file revalidated on every use instead', async () => {
      const response = await serveUpload(
        new Request('http://localhost/uploads/x'),
        ['photo.webp'],
        root,
        { restricted: true },
      )

      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('private, no-cache')
    })

    it('answers 304 without a body to a request that holds the current validator', async () => {
      const etag = (await get(['photo.webp'])).headers.get('ETag')
      expect(etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/)

      for (const header of [etag as string, `W/${etag}`, `"other", ${etag}`]) {
        const response = await get(['photo.webp'], { 'If-None-Match': header })
        expect(response.status).toBe(304)
        expect(response.headers.get('ETag')).toBe(etag)
        expect(await response.text()).toBe('')
      }
    })

    it('sends the file again when the validator is stale', async () => {
      const response = await get(['photo.webp'], { 'If-None-Match': '"5-0"' })

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('hello')
    })

    it('forbids content sniffing', async () => {
      const response = await get(['photo.webp'])

      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
    })
  })

  describe('untrusted content', () => {
    it('forces a download for file types it does not recognise', async () => {
      await writeFile(join(root, 'page.html'), '<script>alert(1)</script>')

      const response = await get(['page.html'])

      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Type')).toBe('application/octet-stream')
      expect(response.headers.get('Content-Disposition')).toBe('attachment')
    })

    it.each([
      ['forged.png', 'image/png'],
      ['forged.txt', 'text/plain; charset=utf-8'],
      ['forged.csv', 'text/csv; charset=utf-8'],
      ['forged.pdf', 'application/pdf'],
    ])(
      'serves %s by its extension, never by its content, and forbids sniffing',
      async (name, type) => {
        await writeFile(join(root, name), '<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>')

        const response = await get([name])

        expect(response.headers.get('Content-Type')).toBe(type)
        expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
      },
    )

    it.each([
      ['a.jpg'],
      ['a.jpeg'],
      ['a.png'],
      ['a.gif'],
      ['a.webp'],
      ['a.svg'],
      ['a.mp4'],
      ['a.webm'],
      ['a.ogg'],
      ['a.mov'],
      ['a.pdf'],
      ['A.PDF'],
    ])('shows %s in the browser (images, video and PDF are previewed)', async (name) => {
      await writeFile(join(root, name), 'x')

      const response = await get([name])

      expect(response.headers.get('Content-Disposition')).toBe('inline')
    })

    it.each([
      ['a.doc'],
      ['a.docx'],
      ['a.xls'],
      ['a.xlsx'],
      ['a.txt'],
      ['a.csv'],
      ['a.bin'],
      ['a.html'],
      ['noextension'],
    ])('sends %s as a download (documents, text and anything unknown)', async (name) => {
      await writeFile(join(root, name), 'x')

      const response = await get([name])

      expect(response.headers.get('Content-Disposition')).toBe('attachment')
    })

    it('sandboxes SVG so embedded scripts cannot run when opened directly', async () => {
      await writeFile(join(root, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')

      const response = await get(['logo.svg'])

      expect(response.headers.get('Content-Type')).toBe('image/svg+xml')
      expect(response.headers.get('Content-Security-Policy')).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      )
    })
  })

  describe('paths outside the uploads directory', () => {
    it.each([
      ['parent segment', ['..', 'secret.txt']],
      ['parent segment after a directory', ['avatars', '..', '..', 'secret.txt']],
      ['slash inside a segment', ['../secret.txt']],
      ['backslash inside a segment', ['..\\secret.txt']],
      ['current-directory segment', ['.', 'photo.webp']],
      ['empty segment', ['', 'photo.webp']],
      ['null byte', ['photo.webp\0.txt']],
      ['no segments', []],
    ])('returns 404 for %s', async (_label, segments) => {
      const response = await get(segments)

      expect(response.status).toBe(404)
    })

    it('returns 404 for a symlink that points outside the uploads directory', async () => {
      await symlink(join(sandbox, 'secret.txt'), join(root, 'link.txt'))

      const response = await get(['link.txt'])

      expect(response.status).toBe(404)
      expect(await response.text()).not.toContain('top secret')
    })

    it('returns 404 through a symlinked directory that points outside', async () => {
      await symlink(sandbox, join(root, 'out'))

      const response = await get(['out', 'secret.txt'])

      expect(response.status).toBe(404)
    })
  })

  describe('missing or non-file targets', () => {
    it('returns 404 when the file does not exist', async () => {
      const response = await get(['missing.pdf'])

      expect(response.status).toBe(404)
    })

    it('returns 404 for a directory', async () => {
      const response = await get(['avatars'])

      expect(response.status).toBe(404)
    })

    it('returns 404 when the uploads directory itself does not exist', async () => {
      await rm(root, { recursive: true, force: true })

      const response = await get(['photo.webp'])

      expect(response.status).toBe(404)
    })

    it('returns 404 for hidden files', async () => {
      await writeFile(join(root, '.env'), 'SECRET=1')

      const response = await get(['.env'])

      expect(response.status).toBe(404)
    })
  })

  describe('range requests', () => {
    it('advertises range support', async () => {
      const response = await get(['photo.webp'])

      expect(response.headers.get('Accept-Ranges')).toBe('bytes')
    })

    it.each([
      ['bytes=1-3', 'ell', 'bytes 1-3/5'],
      ['bytes=3-', 'lo', 'bytes 3-4/5'],
      ['bytes=-2', 'lo', 'bytes 3-4/5'],
      ['bytes=0-0', 'h', 'bytes 0-0/5'],
      ['bytes=2-999', 'llo', 'bytes 2-4/5'],
      ['bytes=-999', 'hello', 'bytes 0-4/5'],
    ])('answers %s with partial content', async (range, body, contentRange) => {
      const response = await get(['photo.webp'], { range })

      expect(response.status).toBe(206)
      expect(response.headers.get('Content-Range')).toBe(contentRange)
      expect(response.headers.get('Content-Length')).toBe(String(body.length))
      expect(await response.text()).toBe(body)
    })

    it.each([['bytes=5-'], ['bytes=9-12'], ['bytes=-0']])(
      'rejects unsatisfiable range %s with 416',
      async (range) => {
        const response = await get(['photo.webp'], { range })

        expect(response.status).toBe(416)
        expect(response.headers.get('Content-Range')).toBe('bytes */5')
      },
    )

    it.each([['bytes=abc'], ['bytes=3-1'], ['items=0-1'], ['bytes=0-1,3-4'], ['bytes=-']])(
      'ignores unsupported range %s and sends the whole file',
      async (range) => {
        const response = await get(['photo.webp'], { range })

        expect(response.status).toBe(200)
        expect(response.headers.get('Content-Range')).toBeNull()
        expect(await response.text()).toBe('hello')
      },
    )
  })

  describe('HEAD requests', () => {
    it('returns headers without a body', async () => {
      const response = await head(['photo.webp'])

      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Type')).toBe('image/webp')
      expect(response.headers.get('Content-Length')).toBe('5')
      expect(response.body).toBeNull()
    })

    it('returns 404 without a body for a missing file', async () => {
      const response = await head(['missing.pdf'])

      expect(response.status).toBe(404)
      expect(response.body).toBeNull()
    })
  })
})
