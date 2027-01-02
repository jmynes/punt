/**
 * The attachment upload must only store content that matches the declared
 * type. These tests run the real content detection against real sample files.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HTML_DOCUMENT,
  OTHER_SAMPLES,
  SVG_DOCUMENT,
  UPLOAD_SAMPLES,
} from '@/__tests__/utils/upload-samples'
import { FilesystemStorage, InMemoryStorage } from '@/lib/file-storage'
import { setFileStorage } from '@/lib/upload-storage'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'test-user-id', name: 'Test User' }),
}))

// No database here: the Upload rows are tested in upload-project.db.test.ts
vi.mock('@/lib/upload-access', () => ({ recordUploads: vi.fn(async () => {}) }))

// Detection is real. Under jsdom the global Uint8Array is not the one Buffer
// extends and file-type accepts nothing else, so it gets a copy it recognises.
vi.mock('file-type', async (importOriginal) => {
  const actual = await importOriginal<typeof import('file-type')>()
  return {
    ...actual,
    fileTypeFromBuffer: (input: Uint8Array) => actual.fileTypeFromBuffer(new Uint8Array(input)),
  }
})

// Default upload settings, without the database
vi.mock('@/lib/system-settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/system-settings')>()),
  getSystemSettings: vi.fn().mockResolvedValue({
    maxImageSizeMB: 10,
    maxVideoSizeMB: 100,
    maxDocumentSizeMB: 25,
    allowedImageTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
    allowedVideoTypes: ['video/mp4', 'video/webm', 'video/ogg', 'video/quicktime'],
    allowedDocumentTypes: [
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'text/plain',
      'text/csv',
    ],
  }),
}))

import { POST } from '../route'

let storage: InMemoryStorage

/**
 * Build an upload request. jsdom mangles File metadata during the
 * Request -> formData() round trip, so the parsed form is supplied directly.
 */
function uploadRequest(files: Array<{ name: string; type: string; content: Buffer }>) {
  const entries = files.map(({ name, type, content }) => ({
    name,
    type,
    size: content.length,
    arrayBuffer: async () =>
      content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength),
  }))
  const request = new Request('http://localhost/api/upload', { method: 'POST' })
  vi.spyOn(request, 'formData').mockResolvedValue({
    getAll: (field: string) => (field === 'files' ? entries : []),
  } as unknown as FormData)
  return request
}

async function upload(type: string, content: Buffer | string, name = 'upload') {
  const buffer = typeof content === 'string' ? Buffer.from(content) : content
  const response = await POST(uploadRequest([{ name, type, content: buffer }]))
  return { status: response.status, body: await response.json() }
}

const storedFiles = () => [...storage.files.entries()]

describe('POST /api/upload: content must match the declared type', () => {
  beforeEach(() => {
    storage = new InMemoryStorage()
    setFileStorage(storage)
  })

  afterEach(() => {
    setFileStorage(new FilesystemStorage())
  })

  describe('a real file of every allowed type', () => {
    it.each(UPLOAD_SAMPLES)(
      'accepts $name and stores it unchanged as .$extension',
      async (sample) => {
        const content = await sample.build()

        const { status, body } = await upload(sample.type, content, `sample.${sample.extension}`)

        expect(status).toBe(200)
        expect(body.files[0].mimetype).toBe(sample.type)
        expect(body.files[0].filename).toMatch(new RegExp(`\\.${sample.extension}$`))
        expect(storedFiles()).toHaveLength(1)
        const [[path, stored]] = storedFiles()
        expect(path.endsWith(`.${sample.extension}`)).toBe(true)
        expect(Buffer.compare(stored, content)).toBe(0)
      },
    )
  })

  describe('markup labelled as another type', () => {
    const svgWithProlog = `<?xml version="1.0" encoding="UTF-8"?>\n${SVG_DOCUMENT}`
    const svgAfterComment = `<!-- drawing -->\n${SVG_DOCUMENT}`
    const bom = '\ufeff'

    it.each([
      ['a bare SVG document', SVG_DOCUMENT, 'image/png'],
      ['a bare SVG document', SVG_DOCUMENT, 'image/jpeg'],
      ['a bare SVG document', SVG_DOCUMENT, 'image/gif'],
      ['a bare SVG document', SVG_DOCUMENT, 'image/webp'],
      ['a bare SVG document', SVG_DOCUMENT, 'video/mp4'],
      ['a bare SVG document', SVG_DOCUMENT, 'application/pdf'],
      ['a bare SVG document', SVG_DOCUMENT, 'application/msword'],
      ['a bare SVG document', SVG_DOCUMENT, 'text/plain'],
      ['a bare SVG document', SVG_DOCUMENT, 'text/csv'],
      ['an SVG document with an XML prolog', svgWithProlog, 'image/png'],
      ['an SVG document with an XML prolog', svgWithProlog, 'text/plain'],
      ['an SVG document after whitespace', `\n\t  ${SVG_DOCUMENT}`, 'text/plain'],
      ['an SVG document after a byte order mark', `${bom}${SVG_DOCUMENT}`, 'text/plain'],
      ['an SVG document after a comment', svgAfterComment, 'text/plain'],
      ['an SVG document in upper case', SVG_DOCUMENT.replace('<svg', '<SVG'), 'text/csv'],
      ['an HTML document', HTML_DOCUMENT, 'image/png'],
      ['an HTML document', HTML_DOCUMENT, 'application/pdf'],
      ['an HTML document', HTML_DOCUMENT, 'text/plain'],
      ['an HTML document', HTML_DOCUMENT, 'text/csv'],
      ['an HTML document without a doctype', '<html><body>hi</body></html>', 'text/plain'],
      ['a script element', '<script>alert(1)</script>', 'text/plain'],
      ['an XML document', '<?xml version="1.0"?><note>hi</note>', 'text/plain'],
      ['an XML document after whitespace', '\n<?xml version="1.0"?><note/>', 'text/csv'],
    ])('rejects %s (%#) labelled as $2', async (_name, content, type) => {
      const { status, body } = await upload(type, content)

      expect(status).toBe(400)
      expect(body.error).toBe('File content does not match declared type')
      expect(storedFiles()).toHaveLength(0)
    })

    it('rejects a UTF-16 SVG document labelled text/plain', async () => {
      const content = Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from(SVG_DOCUMENT, 'utf16le'),
      ])

      expect((await upload('text/plain', content)).status).toBe(400)
      expect(storedFiles()).toHaveLength(0)
    })
  })

  describe('a real file labelled as another allowed type', () => {
    const sample = (name: string) => {
      const found = UPLOAD_SAMPLES.find((candidate) => candidate.name === name)
      if (!found) throw new Error(`no sample named ${name}`)
      return found
    }

    // The browser derives the declared type from the file extension, and files
    // with the wrong extension are common (a WebP saved as .jpg). The content
    // is what counts: it is stored and served as the type it really is.
    it.each([
      ['PNG', 'image/jpeg'],
      ['JPEG', 'image/png'],
      ['WebP', 'image/gif'],
      ['GIF', 'image/webp'],
      ['PDF', 'image/png'],
      ['PNG', 'application/pdf'],
      ['PNG', 'text/plain'],
      ['PDF', 'text/csv'],
      ['MP4', 'video/webm'],
      ['WebM', 'video/mp4'],
      ['QuickTime', 'video/mp4'],
      ['MP4', 'video/quicktime'],
      ['Ogg video', 'video/webm'],
      ['MP4', 'image/gif'],
      ['Word (.docx)', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
      ['Excel (.xlsx)', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['Word (.docx)', 'application/msword'],
    ])('stores a %s labelled %s as what it really is', async (name, type) => {
      const real = sample(name)
      const content = await real.build()

      const { status, body } = await upload(type, content, 'mislabelled')

      expect(status).toBe(200)
      expect(body.files[0].mimetype).toBe(real.type)
      expect(body.files[0].filename).toMatch(new RegExp(`\\.${real.extension}$`))
      expect(storedFiles()).toHaveLength(1)
      const [[path, stored]] = storedFiles()
      expect(path.endsWith(`.${real.extension}`)).toBe(true)
      expect(Buffer.compare(stored, content)).toBe(0)
    })

    it('applies the size limit of the real type, not the declared one', async () => {
      // An image (limit 10 MB) labelled as a video (limit 100 MB)
      const png = await sample('PNG').build()
      const content = Buffer.concat([png, Buffer.alloc(11 * 1024 * 1024)])

      const { status, body } = await upload('video/mp4', content, 'big')

      expect(status).toBe(400)
      expect(body.error).toMatch(/too large/i)
      expect(storedFiles()).toHaveLength(0)
    })

    // A legacy Office file is identified only as an OLE container, and text
    // has no signature at all, so neither can be stored under a corrected type.
    it.each([
      ['Word (.doc)', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['Word (.doc)', 'application/pdf'],
      ['TXT', 'image/png'],
      ['CSV', 'application/pdf'],
      ['TXT', 'video/mp4'],
    ])('rejects a %s labelled %s', async (name, type) => {
      const { status, body } = await upload(type, await sample(name).build())

      expect(status).toBe(400)
      expect(body.error).toBe('File content does not match declared type')
      expect(storedFiles()).toHaveLength(0)
    })
  })

  describe('a real file of a type that is not allowed', () => {
    it.each([
      ['a TIFF', OTHER_SAMPLES.tiff, 'image/png'],
      ['a ZIP archive', OTHER_SAMPLES.zip, 'application/pdf'],
      [
        'a ZIP archive',
        OTHER_SAMPLES.zip,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ],
      ['a ZIP archive', OTHER_SAMPLES.zip, 'text/plain'],
      ['a Matroska video', OTHER_SAMPLES.mkv, 'video/webm'],
      ['Ogg audio', OTHER_SAMPLES.oggAudio, 'video/ogg'],
    ])('rejects %s (%#) labelled as $2', async (_name, build, type) => {
      const { status } = await upload(type, await build())

      expect(status).toBe(400)
      expect(storedFiles()).toHaveLength(0)
    })
  })

  describe('content with no recognisable format', () => {
    it.each([
      'image/png',
      'image/jpeg',
      'video/mp4',
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ])('rejects plain text labelled %s', async (type) => {
      expect((await upload(type, 'just some words\n')).status).toBe(400)
      expect(storedFiles()).toHaveLength(0)
    })

    it('rejects an empty file labelled image/png', async () => {
      expect((await upload('image/png', '')).status).toBe(400)
      expect(storedFiles()).toHaveLength(0)
    })
  })

  describe('variants of an allowed format', () => {
    it('accepts an animated PNG as image/png', async () => {
      expect((await upload('image/png', await OTHER_SAMPLES.apng())).status).toBe(200)
    })

    it('accepts an MP4 with the M4V brand as video/mp4', async () => {
      expect((await upload('video/mp4', await OTHER_SAMPLES.m4v())).status).toBe(200)
    })
  })

  describe('legitimate text and CSV files', () => {
    it.each([
      ['an empty file', ''],
      ['text with a UTF-8 byte order mark', '\ufeffname,amount\nAda,3\n'],
      ['text that mentions tags further down', 'Notes\n\n<svg> and <html> are tags\n'],
      ['text that starts with a comparison', '< 5 items left\n> 3 items sold\n'],
      ['a quoted reply', '<alice> did you see this?\n<bob> yes\n'],
      ['an e-mail address in angle brackets', '<ada@example.com> wrote:\nhello\n'],
      ['Markdown that starts with an HTML comment', '<!-- markdownlint-disable -->\n# Title\n'],
      ['Markdown that starts with centred HTML', '<p align="center">Logo</p>\n\n# Title\n'],
      ['a word that only starts like a tag', '<svgfoo> is not a tag\n'],
      ['a stack trace', 'Error: boom\n    at <anonymous>:1:1\n'],
      ['JSON', '{"name":"Ada","tags":["<svg>"]}\n'],
      ['non-ASCII text', 'Grüße aus Köln — naïve café\n'],
    ])('accepts %s as text/plain', async (_name, content) => {
      const { status } = await upload('text/plain', content)

      expect(status).toBe(200)
      expect(storedFiles()).toHaveLength(1)
    })

    it.each([
      ['a header row and values', 'id,title,points\n1,"Fix <svg> upload",3\n'],
      ['semicolon separators', 'id;title\n1;Erste Zeile\n'],
      ['a formula-like first cell', '=SUM(A1:A2),total\n'],
      ['a cell that starts with an angle bracket', '<5,5-10,>10\n1,2,3\n'],
    ])('accepts a CSV with %s', async (_name, content) => {
      expect((await upload('text/csv', content)).status).toBe(200)
    })

    it('accepts UTF-16 text with a byte order mark (Excel "Unicode Text")', async () => {
      const content = Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from('name\tamount\r\nAda\t3\r\n', 'utf16le'),
      ])

      expect((await upload('text/plain', content)).status).toBe(200)
    })
  })

  it('stores nothing from a request whose first file is rejected', async () => {
    const good = UPLOAD_SAMPLES[0]
    const response = await POST(
      uploadRequest([
        { name: 'bad.png', type: 'image/png', content: Buffer.from(SVG_DOCUMENT) },
        { name: 'good.jpg', type: good.type, content: await good.build() },
      ]),
    )

    expect(response.status).toBe(400)
    expect(storedFiles()).toHaveLength(0)
  })

  describe('several files in one request', () => {
    const sample = (name: string) => {
      const found = UPLOAD_SAMPLES.find((candidate) => candidate.name === name)
      if (!found) throw new Error(`no sample named ${name}`)
      return found
    }

    async function uploadAll(files: Array<{ name: string; type: string; content: Buffer }>) {
      const response = await POST(uploadRequest(files))
      return { status: response.status, body: await response.json() }
    }

    it('stores every file when all are valid', async () => {
      const png = await sample('PNG').build()
      const pdf = await sample('PDF').build()

      const { status, body } = await uploadAll([
        { name: 'a.png', type: 'image/png', content: png },
        { name: 'b.pdf', type: 'application/pdf', content: pdf },
      ])

      expect(status).toBe(200)
      expect(body.files).toHaveLength(2)
      expect(storedFiles()).toHaveLength(2)
    })

    it.each([
      [
        'content that does not match its type',
        { name: 'bad.png', type: 'image/png', content: Buffer.from(SVG_DOCUMENT) },
        'File content does not match declared type',
      ],
      [
        'a type that is not allowed',
        { name: 'bad.exe', type: 'application/x-msdownload', content: Buffer.from('MZ') },
        'File type not allowed: application/x-msdownload',
      ],
      [
        'a size over the limit',
        { name: 'bad.txt', type: 'text/plain', content: Buffer.alloc(26 * 1024 * 1024, 0x61) },
        /File too large: bad\.txt/,
      ],
    ])('stores nothing when a later file has %s', async (_name, bad, error) => {
      const good = { name: 'good.png', type: 'image/png', content: await sample('PNG').build() }

      const { status, body } = await uploadAll([good, bad])

      expect(status).toBe(400)
      expect(body.error).toEqual(expect.stringMatching(error))
      // The valid first file must not be left behind with nothing pointing at it
      expect(storedFiles()).toHaveLength(0)
    })

    it('does not write the name a user gave a file to the server log', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

      await uploadAll([{ name: 'my-diagnosis.html', type: 'text/html', content: Buffer.from('x') }])
      await uploadAll([
        { name: 'my-diagnosis.pdf', type: 'application/pdf', content: Buffer.from('x') },
      ])
      await uploadAll([
        {
          name: 'my-diagnosis.txt',
          type: 'text/plain',
          content: Buffer.alloc(26 * 1024 * 1024, 97),
        },
      ])

      expect(warn).toHaveBeenCalledTimes(3)
      expect(warn.mock.calls.flat().join('\n')).not.toContain('my-diagnosis')
    })

    it('removes the files already written when a later write fails', async () => {
      const writeFile = storage.writeFile.bind(storage)
      let writes = 0
      vi.spyOn(storage, 'writeFile').mockImplementation(async (path, buffer) => {
        writes++
        if (writes === 2) throw new Error('ENOSPC: no space left on device')
        await writeFile(path, buffer)
      })
      vi.spyOn(console, 'error').mockImplementation(() => {})

      const { status } = await uploadAll([
        { name: 'a.png', type: 'image/png', content: await sample('PNG').build() },
        { name: 'b.pdf', type: 'application/pdf', content: await sample('PDF').build() },
        { name: 'c.txt', type: 'text/plain', content: Buffer.from('never written') },
      ])

      expect(status).toBe(500)
      expect(writes).toBe(2)
      expect(storedFiles()).toHaveLength(0)
    })
  })

  describe('text that begins like a binary signature', () => {
    it.each([
      ['text/csv', 'BMW sales,2024\n318i,12\n', 'csv'],
      ['text/plain', 'MZ are my initials\n', 'txt'],
      ['text/plain', 'ID3 tags, explained\n', 'txt'],
      ['text/csv', 'CWS,region,total\n', 'csv'],
      ['text/plain', '%! remember to water the plants\n', 'txt'],
    ])('stores %s content "%s" as .%s', async (type, text, extension) => {
      const { status, body } = await upload(type, text)

      expect(status).toBe(200)
      expect(body.files[0].mimetype).toBe(type)
      expect(body.files[0].filename).toMatch(new RegExp(`\\.${extension}$`))
      expect(storedFiles()).toHaveLength(1)
    })
  })

  // Some allowed formats have a signature short enough for a text to begin
  // with: such a text was "recognised" as that format and stored under its
  // extension, to be served as an image or a video
  describe('text that begins like the signature of an allowed format', () => {
    it.each([
      ['text/plain', 'GIF89a is a format that dates from 1989.\n', 'txt'],
      ['text/csv', 'GIFT ideas,price\nmug,9\n', 'csv'],
      ['text/plain', '%PDF-1.7 is the last version Adobe published itself.\n', 'txt'],
      ['text/plain', 'Get free shipping on all orders this week\n', 'txt'],
      ['text/plain', 'BM is short for bitmap\n', 'txt'],
    ])('stores %s content "%s" as .%s', async (type, text, extension) => {
      const { status, body } = await upload(type, text)

      expect(status).toBe(200)
      expect(body.files[0].mimetype).toBe(type)
      expect(body.files[0].filename).toMatch(new RegExp(`\\.${extension}$`))
      expect(storedFiles()).toHaveLength(1)
      expect(storedFiles()[0][0].endsWith(`.${extension}`)).toBe(true)
    })
  })
})
