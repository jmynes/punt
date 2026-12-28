import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next-auth/react', () => ({
  SessionProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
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
  signOutToLogin: vi.fn(),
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
import { handleUnauthorizedResponse, signOutToLogin } from '@/lib/session-expiry'

const mockUseSession = useSession as ReturnType<typeof vi.fn>
const mockSignOut = vi.mocked(signOut)
const mockSignOutToLogin = vi.mocked(signOutToLogin)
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

  it('signs out and goes to the login page when the server reports the session as invalidated', () => {
    // auth.ts answers with a session whose user is null once the token is invalidated
    mockUseSession.mockReturnValue({
      data: { user: null, expires: validSession.expires },
      status: 'authenticated',
    })

    renderProviders()

    // Through the shared session-expiry exit (sign out, then /login?callbackUrl=...)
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
