import { QueryClient } from '@tanstack/react-query'
import { shouldRetryQuery } from '@/lib/http-error'

/**
 * The app's React Query client (see `src/components/providers.tsx`).
 *
 * Queries are fresh for a minute, do not refetch on window focus, and are not
 * retried after a 4xx answer (see `shouldRetryQuery`).
 */
export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60 * 1000, // 1 minute
        refetchOnWindowFocus: false,
        retry: shouldRetryQuery,
      },
    },
  })
}
