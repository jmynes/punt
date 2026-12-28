import { describe, expect, it } from 'vitest'
import {
  extractUploadPaths,
  isPublicUploadPath,
  isStoredUploadPath,
  uploadPathFromUrl,
} from '../upload-paths'

describe('isPublicUploadPath', () => {
  it.each([
    [['avatars', 'a.webp'], true],
    [['branding', 'logo.webp'], true],
    [['Avatars', 'a.webp'], false],
    [['avatars'], false],
    [['avatars', 'deeper', 'a.webp'], false],
    [['avatars.png'], false],
    [['other', 'a.webp'], false],
    [[], false],
  ])('%j -> %s', (segments, expected) => {
    expect(isPublicUploadPath(segments)).toBe(expected)
  })
})

describe('uploadPathFromUrl', () => {
  it('takes the stored name out of an upload URL', () => {
    expect(uploadPathFromUrl('/uploads/report-1700000000000-ab12cd.pdf')).toBe(
      'report-1700000000000-ab12cd.pdf',
    )
  })

  it.each([
    ['another site', 'https://example.com/uploads/a.png'],
    ['an avatar', '/uploads/avatars/a.webp'],
    ['a parent directory', '/uploads/../a.png'],
    ['no extension', '/uploads/readme'],
    ['a hidden file', '/uploads/.env'],
    ['a query string', '/uploads/a.png?x=1'],
    ['not an upload', '/api/upload'],
  ])('is null for %s', (_name, url) => {
    expect(uploadPathFromUrl(url)).toBeNull()
  })

  it('refuses a name longer than a file name can be', () => {
    expect(isStoredUploadPath(`${'a'.repeat(252)}.png`)).toBe(false)
  })
})

describe('extractUploadPaths', () => {
  it('finds markdown images, HTML images, links and bare URLs', () => {
    const text = [
      '![shot](/uploads/shot-1-aaaaaa.png)',
      '<img src="/uploads/photo-2-bbbbbb.jpg" />',
      '[the spec](/uploads/spec-3-cccccc.pdf "title")',
      'see /uploads/clip-4-dddddd.mp4.',
    ].join('\n')
    expect(extractUploadPaths(text)).toEqual([
      'shot-1-aaaaaa.png',
      'photo-2-bbbbbb.jpg',
      'spec-3-cccccc.pdf',
      'clip-4-dddddd.mp4',
    ])
  })

  it('finds a URL with a base path or an origin in front', () => {
    expect(
      extractUploadPaths('![a](/punt/uploads/a-1-aaaaaa.png) https://host/uploads/b-2-bbbbbb.png'),
    ).toEqual(['a-1-aaaaaa.png', 'b-2-bbbbbb.png'])
  })

  it('lists a file once however often it is embedded', () => {
    expect(extractUploadPaths('/uploads/a-1-aaaaaa.png /uploads/a-1-aaaaaa.png')).toEqual([
      'a-1-aaaaaa.png',
    ])
  })

  it.each([
    ['an avatar or logo', '/uploads/avatars/a.webp and /uploads/branding/logo.webp'],
    ['a deeper path that starts like a file', '/uploads/a.b/c.png'],
    ['prose about the folder', 'files live in /uploads/ and `/uploads/[...path]`'],
    ['a name with no extension', '/uploads/readme'],
    ['nothing', ''],
    ['null', null],
  ])('finds nothing in %s', (_name, text) => {
    expect(extractUploadPaths(text)).toEqual([])
  })
})
