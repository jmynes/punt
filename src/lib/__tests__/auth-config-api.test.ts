/**
 * The proxy's `authorized` callback for API requests (PUNT-449).
 *
 * An unauthenticated request to a protected `/api/*` path is answered with
 * 401 JSON. It used to be redirected to the login page like a page request,
 * which `fetch()` follows: the caller got "200 text/html" for an API call.
 */

import type { NextRequest } from 'next/server'
import type { Session } from 'next-auth'
import { afterEach, describe, expect, it, vi } from 'vitest'

type Env = { demo?: boolean; basePath?: string }

async function authorize(
  url: string,
  options: { headers?: Record<string, string>; auth?: Session | null } & Env = {},
) {
  vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', options.demo ? 'true' : 'false')
  vi.stubEnv('NEXT_PUBLIC_BASE_PATH', options.basePath ?? '')
  vi.resetModules()
  const { authConfig } = await import('@/lib/auth.config')
  const authorized = authConfig.callbacks?.authorized
  if (!authorized) throw new Error('authorized callback not found')

  return authorized({
    auth: options.auth ?? null,
    request: {
      nextUrl: new URL(url, 'http://localhost:3000'),
      headers: new Headers(options.headers),
    } as unknown as NextRequest,
  })
}

const SESSION = {
  user: { id: 'u1', name: 'Someone', email: null },
  expires: new Date(Date.now() + 86_400_000).toISOString(),
} as unknown as Session

async function expectUnauthorizedJson(result: unknown) {
  expect(result).toBeInstanceOf(Response)
  const response = result as Response
  expect(response.status).toBe(401)
  expect(response.headers.get('location')).toBeNull()
  expect(response.headers.get('content-type')).toContain('application/json')
  expect(await response.json()).toEqual({ error: 'Unauthorized' })
}

function expectLoginRedirect(result: unknown, callbackUrl: string) {
  expect(result).toBeInstanceOf(Response)
  const response = result as Response
  expect(response.status).toBe(302)
  const location = new URL(response.headers.get('location') as string)
  expect(location.pathname.endsWith('/login')).toBe(true)
  expect(location.searchParams.get('callbackUrl')).toBe(callbackUrl)
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('unauthenticated API requests', () => {
  it.each([
    '/api/me',
    '/api/projects',
    '/api/projects/PUNT/tickets?limit=5',
    '/api/admin/settings',
    '/api/version',
    '/api/upload',
    '/api/users/events',
    '/api/integrations/git-hook',
    '/api/dashboard/stats',
  ])('%s is answered with 401 JSON, not a redirect to the login page', async (path) => {
    await expectUnauthorizedJson(await authorize(path))
  })

  it('answers 401 under a basePath as well', async () => {
    await expectUnauthorizedJson(await authorize('/punt/api/me', { basePath: '/punt' }))
  })
})

describe('unauthenticated page requests', () => {
  it.each([
    ['/', '/'],
    ['/projects/PUNT/board', '/projects/PUNT/board'],
    ['/projects/PUNT/backlog?ticket=PUNT-1', '/projects/PUNT/backlog?ticket=PUNT-1'],
    ['/admin/settings', '/admin/settings'],
    // Not API paths: only "/api/..." is
    ['/apiary', '/apiary'],
    ['/api', '/api'],
  ])('%s still redirects to the login page with callbackUrl', async (path, callbackUrl) => {
    expectLoginRedirect(await authorize(path), callbackUrl)
  })

  it('still redirects under a basePath, with the basePath stripped from callbackUrl', async () => {
    const result = await authorize('/punt/projects/PUNT/board', { basePath: '/punt' })

    expectLoginRedirect(result, '/projects/PUNT/board')
    expect(new URL((result as Response).headers.get('location') as string).pathname).toBe(
      '/punt/login',
    )
  })

  it.each([
    '/login',
    '/register',
    '/forgot-password',
    '/reset-password',
    '/verify-email',
    '/setup',
  ])('%s stays reachable', async (path) => {
    expect(await authorize(path)).toBe(true)
  })

  it('/invite/<token> stays reachable', async () => {
    expect(await authorize('/invite/abc123')).toBe(true)
  })
})

describe('public API paths are untouched', () => {
  it.each([
    '/api/auth/session',
    '/api/auth/csrf',
    '/api/auth/providers',
    '/api/auth/callback/credentials',
    '/api/auth/signout',
    '/api/auth/register',
    '/api/auth/check-2fa',
    '/api/auth/2fa/verify',
    '/api/auth/forgot-password',
    '/api/auth/reset-password',
    '/api/auth/verify-email',
    '/api/auth/setup',
    '/api/branding',
    '/api/webhooks/github',
  ])('%s passes without a session', async (path) => {
    expect(await authorize(path)).toBe(true)
  })

  it('passes them under a basePath as well', async () => {
    expect(await authorize('/punt/api/auth/session', { basePath: '/punt' })).toBe(true)
    expect(await authorize('/punt/api/branding', { basePath: '/punt' })).toBe(true)
  })

  it('does not make neighbouring paths public', async () => {
    await expectUnauthorizedJson(await authorize('/api/branding/extra'))
  })
})

describe('API key requests', () => {
  it.each(['X-MCP-API-Key', 'X-API-Key'])(
    'a request with %s reaches the route handler without a session',
    async (header) => {
      const result = await authorize('/api/projects/PUNT/tickets', {
        headers: { [header]: `mcp_${'a'.repeat(64)}` },
      })

      // true = NextResponse.next(): the handler validates the key (getMcpUser)
      expect(result).toBe(true)
    },
  )

  it('passes any key through: the handler, not the proxy, rejects a bad one', async () => {
    expect(await authorize('/api/me', { headers: { 'X-MCP-API-Key': 'bogus' } })).toBe(true)
  })

  it('passes under a basePath', async () => {
    const result = await authorize('/punt/api/projects', {
      basePath: '/punt',
      headers: { 'X-MCP-API-Key': `mcp_${'a'.repeat(64)}` },
    })
    expect(result).toBe(true)
  })

  it('an API key does not open pages', async () => {
    const result = await authorize('/projects/PUNT/board', {
      headers: { 'X-MCP-API-Key': `mcp_${'a'.repeat(64)}` },
    })
    expectLoginRedirect(result, '/projects/PUNT/board')
  })
})

describe('signed-in and demo requests', () => {
  it('a signed-in API request passes', async () => {
    expect(await authorize('/api/me', { auth: SESSION })).toBe(true)
  })

  it('a signed-in page request passes', async () => {
    expect(await authorize('/projects/PUNT/board', { auth: SESSION })).toBe(true)
  })

  it('demo mode passes API requests without a session', async () => {
    expect(await authorize('/api/me', { demo: true })).toBe(true)
  })
})
