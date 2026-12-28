/**
 * The Auth.js route: signing out also removes the re-auth grant cookie, and
 * nothing else about the Auth.js responses changes.
 */

import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const authjs = vi.hoisted(() => ({
  GET: vi.fn(),
  POST: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ handlers: authjs }))
// reauth.ts reaches the session through the auth helpers; not used here
vi.mock('@/lib/auth-helpers', () => ({ getSessionBinding: vi.fn() }))

import { GET, POST } from '../route'

const SESSION_CLEARED = 'authjs.session-token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax'

function post(path: string) {
  return new NextRequest(`http://localhost:3000${path}`, { method: 'POST' })
}

describe('POST /api/auth/[...nextauth]', () => {
  beforeEach(() => {
    authjs.POST.mockReset()
    authjs.POST.mockImplementation(async () => {
      const headers = new Headers({ 'Content-Type': 'application/json' })
      headers.append('Set-Cookie', SESSION_CLEARED)
      headers.append('Set-Cookie', 'authjs.callback-url=x; Path=/')
      return new Response(JSON.stringify({ url: 'http://localhost:3000/login' }), {
        status: 200,
        headers,
      })
    })
  })

  it.each(['/api/auth/signout', '/punt/api/auth/signout'])(
    'removes the grant cookie when signing out (%s)',
    async (path) => {
      const response = await POST(post(path))

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ url: 'http://localhost:3000/login' })
      const cookies = response.headers.getSetCookie()
      // What Auth.js set is still there
      expect(cookies).toContain(SESSION_CLEARED)
      expect(cookies).toContain('authjs.callback-url=x; Path=/')
      const grant = cookies.find((cookie) => cookie.startsWith('punt.reauth.admin-users='))
      expect(grant).toMatch(/^punt\.reauth\.admin-users=;/)
      expect(grant).toContain('Max-Age=0')
      expect(grant).toContain('Path=/')
    },
  )

  it.each(['/api/auth/callback/credentials', '/api/auth/session', '/api/auth/signin'])(
    'leaves every other Auth.js response as it is (%s)',
    async (path) => {
      const fromAuthjs = new Response('{}', { status: 200 })
      authjs.POST.mockResolvedValue(fromAuthjs)

      const response = await POST(post(path))

      expect(response).toBe(fromAuthjs)
    },
  )

  it('hands GET requests straight to Auth.js', () => {
    expect(GET).toBe(authjs.GET)
  })
})
