'use client'

import type { UseQueryResult } from '@tanstack/react-query'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useCallback, useEffect, useRef } from 'react'
import { useBoardStore } from '@/stores/board-store'
import { useProjectsStore } from '@/stores/projects-store'
import { useUIStore } from '@/stores/ui-store'
import type { TicketWithRelations } from '@/types'

type TicketsQuery = Pick<
  UseQueryResult<TicketWithRelations[]>,
  'data' | 'isSuccess' | 'isFetching' | 'isFetchedAfterMount' | 'refetch'
>

/**
 * Hook to synchronize ticket URL query parameter with drawer state
 *
 * - Reads `?ticket=PUNT-1` from URL on mount and opens the drawer. The board
 *   this browser remembers can be older than the ticket: a key it does not have
 *   is looked up again in the server's answer before it is given up
 * - Updates URL when `activeTicketId` changes (for shareable links)
 * - Handles sync without infinite loops via ref flag
 *
 * @param projectKey - The project key (e.g., "PUNT"), not the internal ID
 * @param ticketsQuery - What `useTicketsByProject` returned for the project
 */
export function useTicketUrlSync(projectKey: string, ticketsQuery: TicketsQuery) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()

  const { activeTicketId, setActiveTicketId } = useUIStore()
  const { getColumns, _hasHydrated } = useBoardStore()
  const { getProjectByKey } = useProjectsStore()

  // Flag to prevent infinite loops during URL ↔ state sync
  const isSyncingRef = useRef(false)
  // Track if we've processed the initial URL param
  const hasProcessedUrlRef = useRef(false)
  // The ticket that was open on arrival: another one is the user's own choice
  const initialTicketIdRef = useRef(activeTicketId)
  // Whether the tickets have been asked for again because of the URL param
  const hasRefetchedRef = useRef(false)

  // Get project by key to get internal ID for store lookups
  const project = getProjectByKey(projectKey)
  const projectId = project?.id

  // Get all tickets for this project
  const columns = projectId ? getColumns(projectId) : []
  const allTickets = columns.flatMap((col) => col.tickets)

  const { data: fetchedTickets, isSuccess, isFetching, isFetchedAfterMount, refetch } = ticketsQuery

  /**
   * The ticket number of a key from the URL: PUNT-1 is ticket 1 of project PUNT.
   * Null for anything that cannot be a ticket of this project.
   */
  const parseTicketNumber = useCallback(
    (ticketKey: string) => {
      const match = ticketKey.match(/^([A-Za-z][A-Za-z0-9]*)-(\d+)$/i)
      if (!match) return null

      const [, keyPart, numberStr] = match
      // Verify key matches project (case-insensitive)
      if (keyPart.toUpperCase() !== projectKey.toUpperCase()) return null
      return Number.parseInt(numberStr, 10)
    },
    [projectKey],
  )

  /**
   * Get ticket key for a given ticket ID
   */
  const getTicketKey = useCallback(
    (ticketId: string) => {
      const ticket = allTickets.find((t) => t.id === ticketId)
      if (!ticket) return null
      return `${projectKey}-${ticket.number}`
    },
    [allTickets, projectKey],
  )

  // Effect 1: Read URL param on mount and open drawer
  useEffect(() => {
    // Wait for store hydration
    if (!_hasHydrated) return
    // Only process URL once per mount
    if (hasProcessedUrlRef.current) return

    const ticketParam = searchParams.get('ticket')
    const ticketNumber = ticketParam ? parseTicketNumber(ticketParam) : null
    if (ticketNumber === null) {
      hasProcessedUrlRef.current = true
      return
    }

    // The user opened another ticket while this one was being waited for
    if (activeTicketId && activeTicketId !== initialTicketIdRef.current) {
      hasProcessedUrlRef.current = true
      return
    }

    // The server's answer reaches the store one render later: look in both
    const isRequested = (t: TicketWithRelations) => t.number === ticketNumber
    const ticket = allTickets.find(isRequested) ?? fetchedTickets?.find(isRequested)
    if (ticket) {
      hasProcessedUrlRef.current = true
      isSyncingRef.current = true
      setActiveTicketId(ticket.id)
      // Reset flag after state update settles
      requestAnimationFrame(() => {
        isSyncingRef.current = false
      })
      return
    }

    // Not there. That means something only in an answer from after this page
    // was opened: until then (or after a failed request) keep waiting.
    if (!isSuccess || isFetching) return
    if (isFetchedAfterMount) {
      hasProcessedUrlRef.current = true
    } else if (!hasRefetchedRef.current) {
      // Fetched shortly before, so this page did not fetch again by itself
      hasRefetchedRef.current = true
      refetch()
    }
  }, [
    _hasHydrated,
    activeTicketId,
    allTickets,
    fetchedTickets,
    isFetchedAfterMount,
    isFetching,
    isSuccess,
    parseTicketNumber,
    refetch,
    searchParams,
    setActiveTicketId,
  ])

  // Effect 2: Update URL when activeTicketId changes
  useEffect(() => {
    // Skip if we're syncing from URL → state (prevents loop)
    if (isSyncingRef.current) return
    // Wait for store hydration
    if (!_hasHydrated) return
    // Wait for initial URL processing
    if (!hasProcessedUrlRef.current) return

    const currentTicketParam = searchParams.get('ticket')

    if (activeTicketId) {
      // Drawer opened - add/update ticket param
      const ticketKey = getTicketKey(activeTicketId)
      if (ticketKey && ticketKey !== currentTicketParam) {
        const params = new URLSearchParams(searchParams.toString())
        params.set('ticket', ticketKey)
        router.replace(`${pathname}?${params.toString()}`, { scroll: false })
      }
    } else if (currentTicketParam) {
      // Drawer closed - remove ticket param
      const params = new URLSearchParams(searchParams.toString())
      params.delete('ticket')
      const newUrl = params.toString() ? `${pathname}?${params.toString()}` : pathname
      router.replace(newUrl, { scroll: false })
    }
  }, [activeTicketId, _hasHydrated, pathname, router, searchParams, getTicketKey])

  /**
   * Check if URL has a ticket param that should prevent clearing activeTicketId
   */
  const hasTicketParam = useCallback(() => {
    return searchParams.has('ticket')
  }, [searchParams])

  return { hasTicketParam }
}
