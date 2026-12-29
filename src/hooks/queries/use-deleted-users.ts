'use client'

import { useQuery } from '@tanstack/react-query'
import { useIsSystemAdmin } from '@/hooks/use-current-user'
import { apiFetch } from '@/lib/base-path'
import type { DeletedUserRecord } from '@/lib/deleted-user-label'
import { isDemoMode } from '@/lib/demo'

export const deletedUserKeys = {
  all: ['admin', 'deleted-users'] as const,
}

/**
 * The records of deleted accounts, for system administrators. Everybody else
 * gets an empty list without a request: the endpoint would refuse them.
 */
export function useDeletedUserRecords() {
  const { isSystemAdmin } = useIsSystemAdmin()
  return useQuery<DeletedUserRecord[]>({
    queryKey: deletedUserKeys.all,
    queryFn: async () => {
      const res = await apiFetch('/api/admin/deleted-users')
      if (!res.ok) throw new Error('Failed to load deleted accounts')
      return res.json()
    },
    enabled: isSystemAdmin && !isDemoMode(),
    staleTime: 60 * 1000,
  })
}

/**
 * What an administrator may know about one deleted user beyond the name.
 * Undefined for everybody else, and for a record that was erased.
 */
export function useDeletedUserRecord(id: string | null | undefined): DeletedUserRecord | undefined {
  const { data } = useDeletedUserRecords()
  if (!id) return undefined
  return data?.find((record) => record.id === id)
}
