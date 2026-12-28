'use client'

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionProvider, signOut, useSession } from 'next-auth/react'
import { type ReactNode, useEffect, useState } from 'react'
import { DemoInitializer } from '@/components/demo'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useDynamicFavicon } from '@/hooks/use-dynamic-favicon'
import { useRealtimeUsers } from '@/hooks/use-realtime-users'
import { withBasePath } from '@/lib/base-path'
import { isDemoMode } from '@/lib/demo'

/**
 * Component that enables real-time user profile synchronization.
 * Only connects to SSE when user is authenticated.
 * Disabled in demo mode since there's no server.
 *
 * Also signs out when the server reports the session as invalidated.
 */
function RealtimeUsersProvider({ children }: { children: ReactNode }) {
  const { data: session, status } = useSession()

  // Once a token is invalidated (password changed or reset, account disabled or
  // deleted) the server answers with a session that has no user. The cookie
  // still decodes, so the proxy keeps serving pages and sends /login back to
  // the app; signing out clears the cookie so the login page can be reached.
  const isInvalidated = status === 'authenticated' && !session?.user
  useEffect(() => {
    if (isInvalidated) {
      signOut({ callbackUrl: withBasePath('/login') })
    }
  }, [isInvalidated])

  // Only enable SSE when authenticated and not in demo mode
  useRealtimeUsers(status === 'authenticated' && !isInvalidated && !isDemoMode())
  return <>{children}</>
}

/** Updates the favicon based on branding logo mode. */
function DynamicFaviconProvider({ children }: { children: ReactNode }) {
  useDynamicFavicon()
  return <>{children}</>
}

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 60 * 1000, // 1 minute
            refetchOnWindowFocus: false,
          },
        },
      }),
  )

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
    <SessionProvider basePath={basePath ? `${basePath}/api/auth` : undefined}>
      <QueryClientProvider client={queryClient}>
        <DynamicFaviconProvider>
          <TooltipProvider delayDuration={300}>
            <RealtimeUsersProvider>{children}</RealtimeUsersProvider>
          </TooltipProvider>
        </DynamicFaviconProvider>
      </QueryClientProvider>
    </SessionProvider>
  )
}
