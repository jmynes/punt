'use client'

import { QueryClientProvider } from '@tanstack/react-query'
import { SessionProvider, useSession } from 'next-auth/react'
import { type ReactNode, useEffect, useState } from 'react'
import { DemoInitializer } from '@/components/demo'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useDynamicFavicon } from '@/hooks/use-dynamic-favicon'
import { useRealtimeUsers } from '@/hooks/use-realtime-users'
import { setUnauthorizedListener } from '@/lib/base-path'
import { isDemoMode } from '@/lib/demo'
import { createAppQueryClient } from '@/lib/query-client'
import { handleUnauthorizedResponse, signOutIfSessionRejected } from '@/lib/session-expiry'
import { SESSION_REFETCH_INTERVAL_SECONDS } from '@/lib/session-lifetime'

/**
 * Component that enables real-time user profile synchronization.
 * Only connects to SSE when user is authenticated.
 * Disabled in demo mode since there's no server.
 *
 * Also signs out when the server reports the session as invalidated.
 */
function RealtimeUsersProvider({ children }: { children: ReactNode }) {
  const { data: session, status } = useSession()

  // When the server rejects a session (signed out elsewhere with this cookie,
  // password changed or reset, account disabled or deleted) it answers with a
  // session that has no user. The cookie may still decode, so the proxy keeps
  // serving pages and sends /login back to the app; signing out clears the
  // cookie so the login page can be reached.
  //
  // The server is asked once more first: an answer without a user can also
  // belong to a request that was under way while this session was renewed
  // (two-factor switched on or off), and then the browser holds a good cookie
  // that signing out would throw away. Same exit as a 401 or an SSE notice:
  // see src/lib/session-expiry.ts.
  const isInvalidated = status === 'authenticated' && !session?.user
  useEffect(() => {
    if (isInvalidated) {
      signOutIfSessionRejected()
    }
  }, [isInvalidated])

  // Only enable SSE when authenticated and not in demo mode
  useRealtimeUsers(status === 'authenticated' && !isInvalidated && !isDemoMode())
  return <>{children}</>
}

/**
 * Sends the tab to the login page when the server rejects its session
 * (account disabled or deleted, password changed elsewhere): every 401 that
 * `apiFetch` sees is passed to the session-expiry handler.
 * Not mounted in demo mode, where there is no session to lose.
 */
function SessionExpiryGuard({ children }: { children: ReactNode }) {
  useEffect(() => {
    setUnauthorizedListener(handleUnauthorizedResponse)
    return () => setUnauthorizedListener(null)
  }, [])
  return <>{children}</>
}

/** Updates the favicon based on branding logo mode. */
function DynamicFaviconProvider({ children }: { children: ReactNode }) {
  useDynamicFavicon()
  return <>{children}</>
}

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(createAppQueryClient)

  // Demo mode: skip SessionProvider and RealtimeUsersProvider
  if (isDemoMode()) {
    return (
      <DemoInitializer>
        <QueryClientProvider client={queryClient}>
          <DynamicFaviconProvider>
            <TooltipProvider delayDuration={300}>{children}</TooltipProvider>
          </DynamicFaviconProvider>
        </QueryClientProvider>
      </DemoInitializer>
    )
  }

  // Get basePath for subpath deployments (e.g., "/punt")
  const basePath = process.env.NEXT_PUBLIC_BASE_PATH || ''

  return (
    // The hourly refetch issues the session cookie again, so a tab that stays
    // open keeps its session (see src/lib/session-lifetime.ts)
    <SessionProvider
      basePath={basePath ? `${basePath}/api/auth` : undefined}
      refetchInterval={SESSION_REFETCH_INTERVAL_SECONDS}
      refetchWhenOffline={false}
    >
      <QueryClientProvider client={queryClient}>
        <DynamicFaviconProvider>
          <TooltipProvider delayDuration={300}>
            <SessionExpiryGuard>
              <RealtimeUsersProvider>{children}</RealtimeUsersProvider>
            </SessionExpiryGuard>
          </TooltipProvider>
        </DynamicFaviconProvider>
      </QueryClientProvider>
    </SessionProvider>
  )
}
