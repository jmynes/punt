import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sessionProviderProps = vi.hoisted(() => ({ last: null as Record<string, unknown> | null }))

vi.mock('next-auth/react', () => ({
  SessionProvider: ({ children, ...props }: { children: ReactNode }) => {
    sessionProviderProps.last = props
    return <>{children}</>
  },
  useSession: vi.fn(),
  signOut: vi.fn(),
}))

vi.mock('@/hooks/use-realtime-users', () => ({
  useRealtimeUsers: vi.fn(),
}))

vi.mock('@/hooks/use-dynamic-favicon', () => ({
  useDynamicFavicon: vi.fn(),
}))

vi.mock('@/lib/demo', () => ({
  isDemoMode: vi.fn(() => false),
}))

vi.mock('@/lib/session-expiry', () => ({
  signOutIfSessionRejected: vi.fn(),
  handleUnauthorizedResponse: vi.fn(),
}))

vi.mock('@/components/demo', () => ({
  DemoInitializer: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

import { signOut, useSession } from 'next-auth/react'
import { Providers } from '@/components/providers'
import { useRealtimeUsers } from '@/hooks/use-realtime-users'
import { apiFetch } from '@/lib/base-path'
import { isDemoMode } from '@/lib/demo'
import { handleUnauthorizedResponse, signOutIfSessionRejected } from '@/lib/session-expiry'
import { SESSION_MAX_AGE_SECONDS, SESSION_REFETCH_INTERVAL_SECONDS } from '@/lib/session-lifetime'

const mockUseSession = useSession as ReturnType<typeof vi.fn>
const mockSignOut = vi.mocked(signOut)
const mockSignOutToLogin = vi.mocked(signOutIfSessionRejected)
const mockUseRealtimeUsers = vi.mocked(useRealtimeUsers)

const validSession = {
  user: { id: 'user-1', username: 'testuser', name: 'Test User' },
  expires: '2027-01-27T00:00:00.000Z',
}

function renderProviders() {
  return render(
    <Providers>
      <div>app content</div>
    </Providers>,
  )
}

describe('Providers - invalidated session', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('asks the server again, and signs out if it agrees, when a session comes back without a user', () => {
    // auth.ts answers with a session whose user is null for a rejected token.
    // The answer can also be a late one from before the session was renewed,
    // so the exit is the one that checks first (signOutIfSessionRejected).
    mockUseSession.mockReturnValue({
      data: { user: null, expires: validSession.expires },
      status: 'authenticated',
    })

    renderProviders()

    expect(mockSignOutToLogin).toHaveBeenCalledTimes(1)
    expect(mockSignOut).not.toHaveBeenCalled()
    expect(mockUseRealtimeUsers).toHaveBeenLastCalledWith(false)
  })

  it('signs out when a valid session becomes invalidated on a later refresh', () => {
    mockUseSession.mockReturnValue({ data: validSession, status: 'authenticated' })
    const { rerender } = renderProviders()
    expect(mockSignOutToLogin).not.toHaveBeenCalled()

    mockUseSession.mockReturnValue({
      data: { user: null, expires: validSession.expires },
      status: 'authenticated',
    })
    rerender(
      <Providers>
        <div>app content</div>
      </Providers>,
    )

    expect(mockSignOutToLogin).toHaveBeenCalledTimes(1)
  })

  it('leaves a valid session alone', () => {
    mockUseSession.mockReturnValue({ data: validSession, status: 'authenticated' })

    renderProviders()

    expect(screen.getByText('app content')).toBeInTheDocument()
    expect(mockSignOutToLogin).not.toHaveBeenCalled()
    expect(mockUseRealtimeUsers).toHaveBeenLastCalledWith(true)
  })

  it('does nothing while signed out or loading', () => {
    mockUseSession.mockReturnValue({ data: null, status: 'unauthenticated' })
    renderProviders()

    mockUseSession.mockReturnValue({ data: undefined, status: 'loading' })
    renderProviders()

    expect(mockSignOutToLogin).not.toHaveBeenCalled()
  })
})

describe('Providers - keeping the session of an open tab', () => {
  it('asks for the session regularly, far more often than the session lasts', () => {
    mockUseSession.mockReturnValue({ data: validSession, status: 'authenticated' })

    renderProviders()

    // Each answer issues the cookie again with a full lifetime
    expect(sessionProviderProps.last?.refetchInterval).toBe(SESSION_REFETCH_INTERVAL_SECONDS)
    expect(SESSION_REFETCH_INTERVAL_SECONDS).toBeGreaterThan(0)
    expect(SESSION_REFETCH_INTERVAL_SECONDS * 24).toBeLessThanOrEqual(SESSION_MAX_AGE_SECONDS)
  })
})

describe('Providers - 401 responses', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(isDemoMode).mockReturnValue(false)
    mockUseSession.mockReturnValue({ data: validSession, status: 'authenticated' })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => new Response('{}', { status: 401 })),
    )
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('passes every 401 seen by apiFetch to the session-expiry handler while mounted', async () => {
    const { unmount } = renderProviders()

    await apiFetch('/api/projects/PUNT/tickets')
    expect(handleUnauthorizedResponse).toHaveBeenCalledTimes(1)
    expect(handleUnauthorizedResponse).toHaveBeenCalledWith('/api/projects/PUNT/tickets')

    unmount()
    await apiFetch('/api/projects')
    expect(handleUnauthorizedResponse).toHaveBeenCalledTimes(1)
  })

  it('does not listen for 401s in demo mode', async () => {
    vi.mocked(isDemoMode).mockReturnValue(true)
    renderProviders()

    await apiFetch('/api/projects')

    expect(handleUnauthorizedResponse).not.toHaveBeenCalled()
  })
})
