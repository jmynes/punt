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

const sweepUploadsIfDue = vi.hoisted(() => vi.fn())
vi.mock('@/lib/upload-sweep', () => ({ sweepUploadsIfDue }))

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

  it.each(['/api/auth/callback/credentials', '/api/auth/signin'])(
    'leaves every other Auth.js response as it is (%s)',
    async (path) => {
      const fromAuthjs = new Response('{}', { status: 200 })
      authjs.POST.mockResolvedValue(fromAuthjs)

      const response = await POST(post(path))

      expect(response).toBe(fromAuthjs)
    },
  )
})

/**
 * GET and POST /api/auth/session are where Auth.js issues the session cookie.
 * A session the server rejects (signed out, password changed, account
 * disabled) gets an answer without a user, and must get no cookie with it:
 * the answer to a request that was under way while the session was renewed
 * would otherwise replace the renewed cookie with a rejected one.
 */
describe('/api/auth/session', () => {
  const SESSION = 'authjs.session-token=eyJ.token; Path=/; HttpOnly; SameSite=Lax'
  const OTHER = 'authjs.csrf-token=abc; Path=/'

  function answer(body: unknown) {
    const headers = new Headers({ 'Content-Type': 'application/json' })
    headers.append('Set-Cookie', SESSION)
    headers.append('Set-Cookie', OTHER)
    return new Response(JSON.stringify(body), { status: 200, headers })
  }

  const call = (method: 'GET' | 'POST', path = '/api/auth/session') =>
    (method === 'GET' ? GET : POST)(new NextRequest(`http://localhost:3000${path}`, { method }))

  describe.each(['GET', 'POST'] as const)('%s', (method) => {
    beforeEach(() => {
      authjs[method].mockReset()
    })

    it('issues the cookie for a session with a user', async () => {
      authjs[method].mockResolvedValue(answer({ user: { id: 'u1' }, expires: 'later' }))

      const response = await call(method)

      expect(response.headers.getSetCookie()).toEqual([SESSION, OTHER])
      expect(await response.json()).toEqual({ user: { id: 'u1' }, expires: 'later' })
    })

    it.each([
      ['a session without a user', { user: null, expires: 'later' }],
      ['no session', null],
    ])('issues no session cookie for %s', async (_name, body) => {
      authjs[method].mockResolvedValue(answer(body))

      const response = await call(method, '/punt/api/auth/session')

      expect(response.status).toBe(200)
      expect(response.headers.getSetCookie()).toEqual([OTHER])
      expect(await response.json()).toEqual(body)
    })

    it('still lets Auth.js clear a cookie', async () => {
      const headers = new Headers({ 'Content-Type': 'application/json' })
      headers.append('Set-Cookie', SESSION_CLEARED)
      authjs[method].mockResolvedValue(new Response('null', { status: 200, headers }))

      const response = await call(method)

      expect(response.headers.getSetCookie()).toEqual([SESSION_CLEARED])
    })
  })

  it('leaves other GET requests to Auth.js as they are', async () => {
    const fromAuthjs = answer({ csrfToken: 'abc' })
    authjs.GET.mockResolvedValue(fromAuthjs)

    expect(await call('GET', '/api/auth/csrf')).toBe(fromAuthjs)
  })
})

describe('the cleanup of unreferenced uploads', () => {
  beforeEach(() => {
    sweepUploadsIfDue.mockClear()
    authjs.GET.mockReset()
    authjs.GET.mockImplementation(async () => new Response('null', { status: 200 }))
  })

  it.each([
    ['/api/auth/session', 1],
    ['/punt/api/auth/session', 1],
    ['/api/auth/csrf', 0],
  ])('is kept going by the session requests of open tabs (%s)', async (path, calls) => {
    await GET(new NextRequest(`http://localhost:3000${path}`))

    expect(sweepUploadsIfDue).toHaveBeenCalledTimes(calls)
  })
})
