/**
 * The parts of next.config.ts that keep uploaded files behind the access
 * check in src/app/api/uploads/[...path]/route.ts.
 */

import { describe, expect, it } from 'vitest'
import nextConfig from '../../next.config'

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
})
