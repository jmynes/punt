/**
 * The parts of next.config.ts that keep uploaded files behind the access
 * check in src/app/api/uploads/[...path]/route.ts, and the headers that
 * decide who may show a page or a file in a frame.
 */

import { getPathMatch } from 'next/dist/shared/lib/router/utils/path-match'
import { describe, expect, it } from 'vitest'
import nextConfig from '../../next.config'

/**
 * The value of a response header for a request path, as Next.js applies the
 * `headers()` rules (with its own path matcher): every rule whose source
 * matches, in order, a later one replacing an earlier one's value.
 */
async function headerFor(path: string, name: string): Promise<string | undefined> {
  let value: string | undefined
  for (const rule of (await nextConfig.headers?.()) ?? []) {
    if (!getPathMatch(rule.source, { strict: true })(path)) continue
    for (const header of rule.headers) {
      if (header.key.toLowerCase() === name.toLowerCase()) value = header.value
    }
  }
  return value
}

describe('next.config', () => {
  it('sends every /uploads/ request to the handler before static files are considered', async () => {
    const rewrites = await nextConfig.rewrites?.()
    // `beforeFiles`: a file in public/uploads would otherwise be served as is
    expect(rewrites).toMatchObject({
      beforeFiles: [{ source: '/uploads/:path*', destination: '/api/uploads/:path*' }],
    })
  })

  it('does not let the image optimizer fetch local files such as uploads', () => {
    expect(nextConfig.images?.localPatterns).toEqual([])
  })

  describe('framing (X-Frame-Options)', () => {
    it.each([
      '/uploads/report-1700000000000-aaaaaa.pdf',
      '/uploads/avatars/someone.webp',
      '/api/uploads/report-1700000000000-aaaaaa.pdf',
    ])('lets the app itself, and nobody else, frame the uploaded file %s', async (path) => {
      // The attachment preview embeds a PDF with <object>: DENY blanks it
      expect(await headerFor(path, 'X-Frame-Options')).toBe('SAMEORIGIN')
    })

    it.each([
      '/',
      '/login',
      '/projects/PUNT/board',
      '/admin/settings',
      '/api/projects',
      '/api/upload',
      '/api/me/avatar',
      '/api/auth/session',
      // Not the uploads folder, however alike the name
      '/uploadsx/file.pdf',
      '/uploads-old/file.pdf',
      '/api/uploadsx/file.pdf',
      '/projects/uploads/file.pdf',
    ])('lets nobody frame %s', async (path) => {
      expect(await headerFor(path, 'X-Frame-Options')).toBe('DENY')
    })

    it('sets no Content-Security-Policy that would need a matching frame-ancestors', async () => {
      // If one is ever added, uploads need `frame-ancestors 'self'` next to it
      for (const path of ['/', '/uploads/a.pdf', '/api/uploads/a.pdf']) {
        expect(await headerFor(path, 'Content-Security-Policy')).toBeUndefined()
      }
    })

    it.each(['/', '/uploads/a.pdf', '/api/uploads/a.pdf'])(
      'keeps the other security headers on %s',
      async (path) => {
        expect(await headerFor(path, 'X-Content-Type-Options')).toBe('nosniff')
        expect(await headerFor(path, 'Referrer-Policy')).toBe('strict-origin-when-cross-origin')
      },
    )
  })
})
