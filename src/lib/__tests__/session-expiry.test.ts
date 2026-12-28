import { signOut } from 'next-auth/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isDemoMode } from '@/lib/demo'
import { useBoardStore } from '@/stores/board-store'
import {
  handleUnauthorizedResponse,
  logOut,
  navigation,
  signOutIfSessionRejected,
  signOutToLogin,
} from '../session-expiry'

vi.mock('next-auth/react', () => ({ signOut: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))

const mockSignOut = vi.mocked(signOut)
const mockIsDemoMode = vi.mocked(isDemoMode)

let fetchMock: ReturnType<typeof vi.fn>
let assign: ReturnType<typeof vi.spyOn>

/** What GET /api/auth/session answers. */
function sessionEndpointReturns(body: unknown, status = 200) {
  fetchMock.mockImplementation(async () => new Response(JSON.stringify(body), { status }))
}

const REJECTED_SESSION = { user: null, expires: '2099-01-01T00:00:00.000Z' }
const VALID_SESSION = { user: { id: 'u1', name: 'Ada' }, expires: '2099-01-01T00:00:00.000Z' }

beforeEach(() => {
  vi.clearAllMocks()
  mockIsDemoMode.mockReturnValue(false)
  mockSignOut.mockResolvedValue(undefined as never)
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  sessionEndpointReturns(REJECTED_SESSION)
  assign = vi.spyOn(navigation, 'assign').mockImplementation(() => {})
  window.history.pushState({}, '', '/projects/PUNT/board?ticket=PUNT-7')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.history.pushState({}, '', '/')
})

describe('handleUnauthorizedResponse', () => {
  it('signs out and returns to the login page when the session was rejected', async () => {
    await handleUnauthorizedResponse('/api/projects/PUNT/tickets')

    expect(fetchMock).toHaveBeenCalledWith('/api/auth/session', expect.anything())
    expect(mockSignOut).toHaveBeenCalledWith({ redirect: false })
    expect(assign).toHaveBeenCalledTimes(1)
    expect(assign).toHaveBeenCalledWith(
      `/login?callbackUrl=${encodeURIComponent('/projects/PUNT/board?ticket=PUNT-7')}`,
    )
  })

  it('treats a missing session (null body) as rejected', async () => {
    sessionEndpointReturns(null)

    await handleUnauthorizedResponse('/api/dashboard/stats')

    expect(mockSignOut).toHaveBeenCalledTimes(1)
    expect(assign).toHaveBeenCalledTimes(1)
  })

  it.each([
    '/api/auth/check-2fa',
    '/api/auth/2fa/verify',
    '/api/auth/verify-credentials',
    '/api/auth/callback/credentials',
  ])('ignores a 401 from %s (bad credentials, not a dead session)', async (path) => {
    await handleUnauthorizedResponse(path)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(mockSignOut).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
  })

  it('does nothing when the session is still valid (e.g. wrong password in a confirm dialog)', async () => {
    sessionEndpointReturns(VALID_SESSION)

    await handleUnauthorizedResponse('/api/me/password')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(mockSignOut).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
  })

  it.each([
    '/login',
    '/register',
    '/forgot-password',
    '/reset-password',
    '/verify-email',
    '/setup',
  ])('never redirects while already on %s (no loop)', async (page) => {
    window.history.pushState({}, '', `${page}?callbackUrl=%2F`)

    await handleUnauthorizedResponse('/api/projects')

    expect(fetchMock).not.toHaveBeenCalled()
    expect(mockSignOut).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
  })

  it('does nothing in demo mode', async () => {
    mockIsDemoMode.mockReturnValue(true)

    await handleUnauthorizedResponse('/api/projects')

    expect(fetchMock).not.toHaveBeenCalled()
    expect(mockSignOut).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
  })

  it('signs out once when several requests fail at the same time', async () => {
    await Promise.all([
      handleUnauthorizedResponse('/api/projects'),
      handleUnauthorizedResponse('/api/projects/PUNT/tickets'),
      handleUnauthorizedResponse('/api/projects/PUNT/sprints'),
    ])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(mockSignOut).toHaveBeenCalledTimes(1)
    expect(assign).toHaveBeenCalledTimes(1)
  })

  it('leaves the tab alone when the session cannot be checked', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    await handleUnauthorizedResponse('/api/projects')

    sessionEndpointReturns({ error: 'boom' }, 500)
    await handleUnauthorizedResponse('/api/projects')

    expect(mockSignOut).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
  })

  it('does not redirect when signing out fails (the cookie would still be there)', async () => {
    mockSignOut.mockRejectedValueOnce(new Error('network'))

    await handleUnauthorizedResponse('/api/projects')

    expect(assign).not.toHaveBeenCalled()

    // ...and a later 401 can try again
    await handleUnauthorizedResponse('/api/projects')
    expect(assign).toHaveBeenCalledTimes(1)
  })
})

describe('signOutIfSessionRejected', () => {
  // For a notice that some sessions of the user were signed out (two-factor
  // switched on or off): this one may be the session that was kept
  it('leaves the tab alone when the server still accepts the session', async () => {
    sessionEndpointReturns(VALID_SESSION)

    await signOutIfSessionRejected()

    expect(fetchMock).toHaveBeenCalledWith('/api/auth/session', expect.anything())
    expect(mockSignOut).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
  })

  it('signs out and goes to the login page when the session was rejected', async () => {
    await signOutIfSessionRejected()

    expect(mockSignOut).toHaveBeenCalledWith({ redirect: false })
    expect(assign).toHaveBeenCalledWith(
      `/login?callbackUrl=${encodeURIComponent('/projects/PUNT/board?ticket=PUNT-7')}`,
    )
  })

  it('checks once when the notice and a failed request arrive together', async () => {
    await Promise.all([
      signOutIfSessionRejected(),
      handleUnauthorizedResponse('/api/users/events'),
      signOutIfSessionRejected(),
    ])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(mockSignOut).toHaveBeenCalledTimes(1)
  })

  it('leaves the tab alone when the session cannot be checked', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))

    await signOutIfSessionRejected()

    expect(mockSignOut).not.toHaveBeenCalled()
  })

  it('does nothing in demo mode or on the login page', async () => {
    mockIsDemoMode.mockReturnValue(true)
    await signOutIfSessionRejected()
    mockIsDemoMode.mockReturnValue(false)
    window.history.pushState({}, '', '/login')
    await signOutIfSessionRejected()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(mockSignOut).not.toHaveBeenCalled()
  })
})

describe('signOutToLogin', () => {
  it('signs out and keeps the current page as callbackUrl', async () => {
    await signOutToLogin()

    expect(mockSignOut).toHaveBeenCalledWith({ redirect: false })
    expect(assign).toHaveBeenCalledWith(
      `/login?callbackUrl=${encodeURIComponent('/projects/PUNT/board?ticket=PUNT-7')}`,
    )
  })

  it('does nothing in demo mode or on the login page', async () => {
    mockIsDemoMode.mockReturnValue(true)
    await signOutToLogin()
    mockIsDemoMode.mockReturnValue(false)
    window.history.pushState({}, '', '/login')
    await signOutToLogin()

    expect(mockSignOut).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
  })

  it('clears the project data cached for the session that ended', async () => {
    useBoardStore.setState({ projects: { p1: [] }, _hasHydrated: true })

    await signOutToLogin()

    // Tickets of a disabled or deleted account must not stay in localStorage
    expect(useBoardStore.getState().projects).toEqual({})
  })

  it('keeps the cached data when signing out failed (the session may still be there)', async () => {
    useBoardStore.setState({ projects: { p1: [] }, _hasHydrated: true })
    mockSignOut.mockRejectedValue(new Error('network'))

    await signOutToLogin()

    expect(assign).not.toHaveBeenCalled()
    expect(Object.keys(useBoardStore.getState().projects)).toEqual(['p1'])
  })
})

describe('logOut', () => {
  it('signs out, clears the cached project data and goes to the login page', async () => {
    useBoardStore.setState({ projects: { p1: [] }, _hasHydrated: true })

    await logOut()

    expect(mockSignOut).toHaveBeenCalledWith({ redirect: false })
    expect(useBoardStore.getState().projects).toEqual({})
    // No callbackUrl: the user chose to leave
    expect(assign).toHaveBeenCalledWith('/login')
  })
})

describe('with NEXT_PUBLIC_BASE_PATH set', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('NEXT_PUBLIC_BASE_PATH', '/punt')
  })
  afterEach(() => vi.unstubAllEnvs())

  it('checks the session and redirects under the base path, with an app-relative callbackUrl', async () => {
    const mod = await import('../session-expiry')
    const assignUnderBasePath = vi.spyOn(mod.navigation, 'assign').mockImplementation(() => {})
    window.history.pushState({}, '', '/punt/projects/PUNT/backlog')

    await mod.handleUnauthorizedResponse('/api/projects')

    expect(fetchMock).toHaveBeenCalledWith('/punt/api/auth/session', expect.anything())
    expect(assignUnderBasePath).toHaveBeenCalledWith(
      `/punt/login?callbackUrl=${encodeURIComponent('/projects/PUNT/backlog')}`,
    )
  })
})
