import { afterEach, describe, expect, it, vi } from 'vitest'

/** Load the module as built with (or without) NEXT_PUBLIC_BASE_PATH. */
async function load(basePath: string) {
  vi.resetModules()
  vi.stubEnv('NEXT_PUBLIC_BASE_PATH', basePath)
  return import('../image-url')
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

const UPLOAD = '/uploads/shot-1700000000000-aaaaaa.png'

describe('displayImageUrl', () => {
  it('leaves an upload URL as it is when the app has no base path', async () => {
    const { displayImageUrl } = await load('')

    expect(displayImageUrl(UPLOAD)).toBe(UPLOAD)
  })

  it('puts the base path in front of an upload URL', async () => {
    const { displayImageUrl } = await load('/punt')

    expect(displayImageUrl(UPLOAD)).toBe(`/punt${UPLOAD}`)
    expect(displayImageUrl('/uploads/avatars/me.webp')).toBe('/punt/uploads/avatars/me.webp')
  })

  it.each([
    ['a URL that already carries the base path', `/punt${UPLOAD}`],
    ['another site', 'https://example.com/uploads/a.png'],
    ['a protocol-relative URL', '//example.com/uploads/a.png'],
    ['an inline image', 'data:image/png;base64,AAAA'],
    ['another path of the app', '/logo.png'],
  ])('leaves %s alone', async (_name, src) => {
    const { displayImageUrl } = await load('/punt')

    expect(displayImageUrl(src)).toBe(src)
  })
})

describe('parseImageUrl', () => {
  it.each([
    ['an https URL', 'https://example.com/image.jpg'],
    ['an http URL with a query', 'http://example.com/i?id=1&size=2'],
    ['the URL of an upload of this app', UPLOAD],
    ['an inline PNG', 'data:image/png;base64,iVBORw0KGgo='],
  ])('accepts %s and stores it unchanged', async (_name, value) => {
    const { parseImageUrl } = await load('')

    expect(parseImageUrl(value)).toEqual({ ok: true, src: value })
  })

  it('ignores spaces around the URL', async () => {
    const { parseImageUrl } = await load('')

    expect(parseImageUrl(`  ${UPLOAD} `)).toEqual({ ok: true, src: UPLOAD })
  })

  it('stores an upload URL without the base path it was typed with', async () => {
    const { parseImageUrl } = await load('/punt')

    expect(parseImageUrl(`/punt${UPLOAD}`)).toEqual({ ok: true, src: UPLOAD })
    expect(parseImageUrl(UPLOAD)).toEqual({ ok: true, src: UPLOAD })
  })

  it.each([
    ['nothing', '   '],
    ['a javascript: URL', 'javascript:alert(1)'],
    ['a javascript: URL in capitals', 'JavaScript:alert(1)'],
    ['an inline SVG', 'data:image/svg+xml;base64,PHN2Zz4='],
    ['an inline page', 'data:text/html;base64,PGI+'],
    ['an inline image that is not base64', 'data:image/png,<script>'],
    ['a file: URL', 'file:///etc/passwd'],
    ['an ftp: URL', 'ftp://example.com/a.png'],
    ['a scheme without a host', 'https://'],
    ['a relative path', 'images/a.png'],
    ['another path of the app', '/api/me'],
    ['a folder of the uploads directory', '/uploads/avatars/me.webp'],
    ['a parent directory', '/uploads/../.env'],
    ['a protocol-relative URL', '//example.com/a.png'],
    ['plain text', 'not a url'],
  ])('refuses %s', async (_name, value) => {
    const { parseImageUrl } = await load('')

    expect(parseImageUrl(value).ok).toBe(false)
  })
})
