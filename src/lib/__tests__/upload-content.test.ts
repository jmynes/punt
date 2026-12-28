import { describe, expect, it, vi } from 'vitest'
import {
  BINARY_SAMPLES,
  HTML_DOCUMENT,
  OTHER_SAMPLES,
  SVG_DOCUMENT,
  UPLOAD_SAMPLES,
} from '@/__tests__/utils/upload-samples'

// Detection is real. Under jsdom the global Uint8Array is not the one Buffer
// extends and file-type accepts nothing else, so it gets a copy it recognises.
vi.mock('file-type', async (importOriginal) => {
  const actual = await importOriginal<typeof import('file-type')>()
  return {
    ...actual,
    fileTypeFromBuffer: (input: Uint8Array) => actual.fileTypeFromBuffer(new Uint8Array(input)),
  }
})

import { checkUploadContent, looksLikeText, startsLikeMarkupDocument } from '../upload-content'

const DEFAULT_TYPES = UPLOAD_SAMPLES.map((sample) => sample.type)

const check = (content: Buffer | string, declaredType: string, allowedTypes = DEFAULT_TYPES) =>
  checkUploadContent(
    typeof content === 'string' ? Buffer.from(content) : content,
    declaredType,
    allowedTypes,
  )

describe('checkUploadContent', () => {
  describe('every default type against a real file of every default type', () => {
    // .doc and .xls share one container, which is all the signature shows
    const isLegacyOffice = (extension: string) => extension === 'doc' || extension === 'xls'

    // The full matrix. The result is the type the file is stored as: the
    // declared one when the content fits it, otherwise the type the content
    // really is, when its signature says which. null means refused.
    const cases = UPLOAD_SAMPLES.flatMap((content) =>
      UPLOAD_SAMPLES.map((declared) => {
        const fits =
          content.type === declared.type ||
          (isLegacyOffice(content.extension) && isLegacyOffice(declared.extension)) ||
          // Any text is valid for both text types
          (content.type.startsWith('text/') && declared.type.startsWith('text/'))
        // Text has no signature and a legacy Office file an ambiguous one
        const identifiable = !content.type.startsWith('text/') && !isLegacyOffice(content.extension)
        return {
          content,
          declared: declared.type,
          storedAs: fits ? declared.type : identifiable ? content.type : null,
        }
      }),
    )

    it.each(cases)('$content.name declared as $declared: $storedAs', async (testCase) => {
      const result = await check(await testCase.content.build(), testCase.declared)

      expect(result.ok ? result.type : null).toBe(testCase.storedAs)
    })
  })

  it('reports what refused content was identified as', async () => {
    const tiff = await OTHER_SAMPLES.tiff()

    expect(await check(tiff, 'image/jpeg')).toEqual({ ok: false, detected: 'image/tiff' })
    expect(await check('plain words', 'image/jpeg')).toEqual({ ok: false, detected: null })
    expect(await check(SVG_DOCUMENT, 'text/plain')).toEqual({ ok: false, detected: 'markup' })
  })

  it('does not relabel content as a type that is not allowed', async () => {
    const png = await UPLOAD_SAMPLES[1].build()
    const withoutPng = DEFAULT_TYPES.filter((type) => type !== 'image/png')

    expect(await check(png, 'image/jpeg', withoutPng)).toEqual({ ok: false, detected: 'image/png' })
  })

  describe('markup', () => {
    it.each(DEFAULT_TYPES)('rejects an SVG document declared as %s', async (type) => {
      expect((await check(SVG_DOCUMENT, type)).ok).toBe(false)
    })

    it.each(DEFAULT_TYPES)('rejects an HTML document declared as %s', async (type) => {
      expect((await check(HTML_DOCUMENT, type)).ok).toBe(false)
    })

    it.each(DEFAULT_TYPES)('rejects an XML document declared as %s', async (type) => {
      expect((await check('<?xml version="1.0"?><note>hi</note>', type)).ok).toBe(false)
    })
  })

  describe('variants and near misses', () => {
    it('accepts an animated PNG as image/png and an M4V as video/mp4', async () => {
      expect((await check(await OTHER_SAMPLES.apng(), 'image/png')).ok).toBe(true)
      expect((await check(await OTHER_SAMPLES.m4v(), 'video/mp4')).ok).toBe(true)
    })

    it.each([
      ['TIFF', OTHER_SAMPLES.tiff, 'image/png', 'image/tiff'],
      ['Matroska', OTHER_SAMPLES.mkv, 'video/webm', 'video/matroska'],
      ['Ogg audio', OTHER_SAMPLES.oggAudio, 'video/ogg', 'audio/ogg'],
      [
        'a ZIP archive',
        OTHER_SAMPLES.zip,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/zip',
      ],
      ['a ZIP archive', OTHER_SAMPLES.zip, 'text/plain', 'application/zip'],
    ])('rejects %s (%#) under a default type', async (_name, build, declared, detected) => {
      expect(await check(await build(), declared)).toEqual({ ok: false, detected })
    })
  })

  describe('text that begins like a binary signature', () => {
    // file-type identifies these formats by their first two or three bytes
    const TEXT_WITH_SIGNATURE: Array<[string, string]> = [
      ['BM', 'BMW sales,2024\n318i,12\n'],
      ['MZ', 'MZ are my initials\nNotes follow.\n'],
      ['ID3', 'ID3 tags, explained\n'],
      ['CWS', 'CWS,region,total\nnorth,3\n'],
      ['%!', '%! remember to water the plants\n'],
    ]

    it.each(
      TEXT_WITH_SIGNATURE.flatMap(([prefix, text]) =>
        ['text/plain', 'text/csv'].map((type) => [prefix, type, text] as const),
      ),
    )('accepts text starting with "%s" declared as %s', async (_prefix, type, text) => {
      expect(await check(text, type)).toEqual({ ok: true, type })
    })

    it('accepts UTF-8 text with non-ASCII characters after such a prefix', async () => {
      expect(await check('BMW Zürich, Köln, 東京\n', 'text/csv')).toEqual({
        ok: true,
        type: 'text/csv',
      })
    })

    it('accepts a long text whose multi-byte character straddles the inspected prefix', async () => {
      const text = `BM${'é'.repeat(20_000)}`
      expect(await check(text, 'text/plain')).toEqual({ ok: true, type: 'text/plain' })
    })

    it.each([
      ['a NUL byte', Buffer.from('BMW sales\0,2024\n')],
      ['a control character', Buffer.from('MZ notes\u0001\n')],
      ['bytes that are not UTF-8', Buffer.concat([Buffer.from('BMW '), Buffer.from([0xff, 0xfe])])],
    ])('refuses content with %s after the signature', async (_name, content) => {
      expect((await check(content, 'text/plain')).ok).toBe(false)
    })

    it.each([
      ['a BMP image', BINARY_SAMPLES.bmp, 'image/bmp'],
      ['a Windows executable', BINARY_SAMPLES.exe, 'application/x-msdownload'],
      ['an MP3 with an ID3 tag', BINARY_SAMPLES.mp3, 'audio/mpeg'],
      ['a compressed Flash file', BINARY_SAMPLES.swf, 'application/x-shockwave-flash'],
      ['a PostScript document', BINARY_SAMPLES.postScript, 'application/postscript'],
    ])('still refuses %s declared as text', async (_name, build, detected) => {
      expect(await check(build(), 'text/plain')).toEqual({ ok: false, detected })
      expect(await check(build(), 'text/csv')).toEqual({ ok: false, detected })
    })
  })

  // The signatures of some allowed formats are short enough for ordinary
  // text to begin with them too. Such a text is not a mislabelled image:
  // relabelling is for real files, and a real file of these formats is not text.
  describe('text that begins like the signature of an allowed format', () => {
    const TEXT_WITH_ALLOWED_SIGNATURE: Array<[string, string]> = [
      ['image/gif', 'GIF89a is a format that dates from 1989.\nIt is still everywhere.\n'],
      ['image/gif', 'GIFT ideas for the team\n- a plant\n- a mug\n'],
      ['application/pdf', '%PDF is how every PDF file begins\n'],
      ['application/pdf', '%PDF-1.7 is the last version Adobe published itself.\nNotes follow.\n'],
      ['image/webp', 'RIFFxxxxWEBP is the layout of the header\n'],
      ['video/quicktime', 'Get free shipping on all orders this week\n'],
      ['video/quicktime', 'The moov atom, explained\n'],
      ['video/mp4', 'abcdftypisom and the other brands\n'],
    ]

    it.each(
      TEXT_WITH_ALLOWED_SIGNATURE.flatMap(([signature, text]) =>
        ['text/plain', 'text/csv'].map((type) => [text.split('\n')[0], type, signature] as const),
      ),
    )('keeps "%s" declared as %s (not %s)', async (firstLine, type) => {
      const text = TEXT_WITH_ALLOWED_SIGNATURE.find(([, t]) => t.startsWith(firstLine))?.[1] ?? ''

      expect(await check(text, type)).toEqual({ ok: true, type })
    })

    it('keeps text starting with "BM" as text too (a format that is not allowed)', async () => {
      expect(await check('BM is short for bitmap\n', 'text/plain')).toEqual({
        ok: true,
        type: 'text/plain',
      })
    })

    it('keeps UTF-16 text with a byte order mark that says GIF on its first line', async () => {
      const utf16 = Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from('GIF89a notes\n', 'utf16le'),
      ])

      expect(await check(utf16, 'text/plain')).toEqual({ ok: true, type: 'text/plain' })
    })

    it.each([
      ['image/png', 'GIF89a is a format that dates from 1989.\n', 'image/gif'],
      ['image/jpeg', '%PDF-1.7 is the last version Adobe published itself.\n', 'application/pdf'],
      ['video/mp4', 'Get free shipping on all orders this week\n', 'video/quicktime'],
    ])(
      'refuses such a text declared as %s: it is no file of the format it begins like',
      async (declared, text, detected) => {
        expect(await check(text, declared)).toEqual({ ok: false, detected })
      },
    )

    // The other way round: a real file is not text, whatever it was labelled
    it.each(
      UPLOAD_SAMPLES.filter(
        (sample) => !sample.type.startsWith('text/') && !['doc', 'xls'].includes(sample.extension),
      ).flatMap((sample) => ['text/plain', 'text/csv'].map((type) => [sample, type] as const)),
    )('still stores a real $name labelled %s as what it is', async (sample, type) => {
      expect(await check(await sample.build(), type)).toEqual({ ok: true, type: sample.type })
    })

    describe('PDF, the one allowed format a real file of which can be all text', () => {
      const pdf = async () => {
        const sample = UPLOAD_SAMPLES.find((candidate) => candidate.name === 'PDF')
        return (await sample?.build()) as Buffer
      }

      it('the sample PDF is text from the first byte to the last', async () => {
        expect(looksLikeText(await pdf())).toBe(true)
      })

      it('stores a PDF that is all text as a PDF: it has the structure of one', async () => {
        expect(await check(await pdf(), 'text/plain')).toEqual({
          ok: true,
          type: 'application/pdf',
        })
      })

      it('stores a PDF with the usual binary comment line as a PDF', async () => {
        const text = (await pdf()).toString('latin1')
        const binary = Buffer.from(text.replace('\n', '\n%\u00e2\u00e3\u00cf\u00d3\n'), 'latin1')

        expect(await check(binary, 'text/plain')).toEqual({ ok: true, type: 'application/pdf' })
      })

      it('keeps a text that begins "%PDF-1.7" and has no PDF structure as text', async () => {
        const notes = `%PDF-1.7\n${'A line of notes about the format.\n'.repeat(400)}`

        expect(await check(notes, 'text/plain')).toEqual({ ok: true, type: 'text/plain' })
      })

      it('keeps a text that only mentions the end-of-file marker as text', async () => {
        const notes = '%PDF files end with %%EOF, after the startxref keyword.\n'

        expect(await check(notes, 'text/plain')).toEqual({ ok: true, type: 'text/plain' })
      })
    })
  })

  describe('a type an administrator added', () => {
    const withExtras = [...DEFAULT_TYPES, 'application/zip', 'application/json', 'audio/ogg']

    it('accepts content identified as that type', async () => {
      expect((await check(await OTHER_SAMPLES.zip(), 'application/zip', withExtras)).ok).toBe(true)
    })

    it('ignores codec parameters when comparing types', async () => {
      // The first page of an Ogg Opus stream: file-type reports "audio/ogg; codecs=opus"
      const opus = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24), Buffer.from('OpusHead')])

      expect((await check(opus, 'audio/ogg', ['audio/ogg'])).ok).toBe(true)
    })

    it('accepts content with no signature', async () => {
      expect((await check('{"a":1}', 'application/json', withExtras)).ok).toBe(true)
    })

    it('rejects content identified as a type that is not allowed', async () => {
      expect(await check(await OTHER_SAMPLES.tiff(), 'application/json', withExtras)).toEqual({
        ok: false,
        detected: 'image/tiff',
      })
    })
  })
})

describe('startsLikeMarkupDocument', () => {
  const utf16 = (text: string, bigEndian = false) => {
    const body = Buffer.from(text, 'utf16le')
    return Buffer.concat([
      Buffer.from(bigEndian ? [0xfe, 0xff] : [0xff, 0xfe]),
      bigEndian ? body.swap16() : body,
    ])
  }

  it.each([
    ['an SVG element', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
    ['an SVG element split over lines', '<svg\n  xmlns="http://www.w3.org/2000/svg">'],
    ['an upper-case SVG element', '<SVG>'],
    ['an XML declaration', '<?xml version="1.0"?>'],
    ['an XML stylesheet instruction', '<?xml-stylesheet href="a.xsl"?>'],
    ['a doctype', '<!DOCTYPE html>'],
    ['an SVG doctype', '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x">'],
    ['an html element', '<html lang="en">'],
    ['a head element', '<head>'],
    ['a body element', '<body onload="x()">'],
    ['a script element', '<script>alert(1)</script>'],
    ['a self-closing script element', '<script/>'],
    ['an iframe', '<iframe src="x">'],
    ['leading whitespace', ' \t\r\n<svg>'],
    ['a UTF-8 byte order mark', '\ufeff<svg>'],
    ['a comment first', '<!-- made by hand -->\n<svg>'],
    ['several comments first', '<!-- a --><!-- b -->\n\n<html>'],
  ])('is true for %s', (_name, text) => {
    expect(startsLikeMarkupDocument(Buffer.from(text))).toBe(true)
  })

  it('is true for UTF-16 markup with a byte order mark', () => {
    expect(startsLikeMarkupDocument(utf16(SVG_DOCUMENT))).toBe(true)
    expect(startsLikeMarkupDocument(utf16(SVG_DOCUMENT, true))).toBe(true)
  })

  it.each([
    ['empty content', ''],
    ['plain text', 'hello world'],
    ['CSV', 'a,b,c\n1,2,3\n'],
    ['a tag further down', 'see below\n<svg>'],
    ['a longer word that starts like a tag', '<svgfoo>'],
    ['a name in angle brackets', '<alice> hello'],
    ['an e-mail address in angle brackets', '<ada@example.com>'],
    ['a comparison', '< 5'],
    ['a paragraph fragment', '<p align="center">Title</p>'],
    ['a div fragment', '<div class="note">'],
    ['a comment followed by text', '<!-- note -->\n# Title'],
    ['an unterminated comment', '<!-- <svg>'],
    ['a closing tag', '</svg>'],
    ['a lone bracket', '<'],
  ])('is false for %s', (_name, text) => {
    expect(startsLikeMarkupDocument(Buffer.from(text))).toBe(false)
  })

  it('is false for UTF-16 text with a byte order mark', () => {
    expect(startsLikeMarkupDocument(utf16('name\tamount\r\n'))).toBe(false)
    expect(startsLikeMarkupDocument(utf16('name\tamount\r\n', true))).toBe(false)
  })

  it('only looks at the start of a large file', () => {
    const text = `${'x'.repeat(5000)}\n<svg>`

    expect(startsLikeMarkupDocument(Buffer.from(text))).toBe(false)
  })
})
