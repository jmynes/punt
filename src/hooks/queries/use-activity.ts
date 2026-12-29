'use client'

import { useInfiniteQuery } from '@tanstack/react-query'
import { apiFetch } from '@/lib/base-path'
import type { DeletedUserSummary } from '@/lib/deleted-user-label'
import { isDemoMode } from '@/lib/demo'
import { HttpError } from '@/lib/http-error'
import { areServerIds } from '@/lib/temp-id'
import type { UserSummary } from '@/types'

/** Somebody named in an assignee change whose account was deleted since. */
export interface DeletedAssigneeValue {
  id: string
  name: string
  deleted: true
}

/** Activity value can be a string, user object (for assignee), or null */
export type ActivityValue = string | UserSummary | DeletedAssigneeValue | null

/** The agent that performed an entry, when it arrived through an agent's MCP API key. */
export interface ActivityAgent {
  id: string | null
  name: string
}

/** A single field change within an activity or group. */
export interface ActivityChange {
  action: string
  field: string | null
  oldValue: ActivityValue
  newValue: ActivityValue
}

/** A single activity entry in the timeline. */
export interface ActivityEntry {
  type: 'activity'
  id: string
  user: UserSummary | null
  /** Who did this, by name, when their account was deleted since. */
  deletedUser?: DeletedUserSummary | null
  /** Set when the user's agent performed this, rather than the user by hand. */
  agent?: ActivityAgent | null
  action: string
  field: string | null
  oldValue: ActivityValue
  newValue: ActivityValue
  createdAt: string
}

/** A grouped activity entry (multiple changes from one action). */
export interface ActivityGroupEntry {
  type: 'activity_group'
  id: string
  user: UserSummary | null
  /** Who did this, by name, when their account was deleted since. */
  deletedUser?: DeletedUserSummary | null
  /** Set when the user's agent performed this, rather than the user by hand. */
  agent?: ActivityAgent | null
  changes: ActivityChange[]
  createdAt: string
}

/** A comment entry in the timeline. */
export interface CommentEntry {
  type: 'comment'
  id: string
  user: UserSummary | null
  /** Who did this, by name, when their account was deleted since. */
  deletedUser?: DeletedUserSummary | null
  /** Set when the user's agent performed this, rather than the user by hand. */
  agent?: ActivityAgent | null
  content: string
  isSystemGenerated: boolean
  source: string | null
  isEdited: boolean
  createdAt: string
}

/** A union type for all timeline entries. */
export type TimelineEntry = ActivityEntry | ActivityGroupEntry | CommentEntry

/** The paginated response from the activity API. */
export interface ActivityResponse {
  entries: TimelineEntry[]
  nextCursor: string | null
  hasMore: boolean
}

export const activityKeys = {
  all: ['activity'] as const,
  forTicket: (projectId: string, ticketId: string) => ['activity', projectId, ticketId] as const,
}

/**
 * Fetch paginated activity timeline for a ticket.
 * Uses infinite query for cursor-based pagination.
 */
export function useTicketActivity(projectId: string, ticketId: string) {
  return useInfiniteQuery<ActivityResponse>({
    queryKey: activityKeys.forTicket(projectId, ticketId),
    queryFn: async ({ pageParam }) => {
      // Demo mode has no database-backed activity log, so there is nothing to fetch.
      if (isDemoMode()) {
        return { entries: [], nextCursor: null, hasMore: false }
      }
      const params = new URLSearchParams({ limit: '30' })
      if (pageParam) {
        params.set('cursor', pageParam as string)
      }
      const res = await apiFetch(
        `/api/projects/${projectId}/tickets/${ticketId}/activity?${params.toString()}`,
      )
      if (!res.ok) {
        const error = await res.json()
        throw new HttpError(res.status, error.error || 'Failed to fetch activity')
      }
      return res.json()
    },
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    // Not while either id is an optimistic placeholder (see @/lib/temp-id)
    enabled: areServerIds(projectId, ticketId),
  })
}
