import { NextResponse } from 'next/server'
import { type AgentSummary, loadLiveAgentNames, toAgentSummary } from '@/lib/agent-attribution'
import { handleApiError, notFoundError } from '@/lib/api-utils'
import { requireAuth, requireMembership, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import type { DeletedUserSummary } from '@/lib/deleted-user-label'
import { loadDeletedUserNames, toDeletedUserSummary } from '@/lib/deleted-users'
import { USER_SELECT_SUMMARY } from '@/lib/prisma-selects'

/**
 * GET /api/projects/[projectId]/tickets/[ticketId]/activity
 * Returns a unified activity timeline including audit trail entries and comments.
 * Supports cursor-based pagination.
 *
 * Query params:
 *   - cursor: ISO timestamp to fetch entries before (for pagination)
 *   - limit: number of entries to return (default 30, max 100)
 *   - type: filter by entry type ('activity' | 'comment' | 'all', default 'all')
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ projectId: string; ticketId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, ticketId } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check project membership
    await requireMembership(user.id, projectId)

    // Verify ticket exists and belongs to project
    const ticket = await db.ticket.findFirst({
      where: { id: ticketId, projectId },
      select: { id: true },
    })

    if (!ticket) {
      return notFoundError('Ticket')
    }

    // Parse query params
    const url = new URL(request.url)
    const cursor = url.searchParams.get('cursor')
    const limitParam = url.searchParams.get('limit')
    const typeFilter = url.searchParams.get('type') ?? 'all'

    const limit = Math.min(Math.max(Number(limitParam) || 30, 1), 100)

    // Build date filter for cursor-based pagination
    const cursorDate = cursor ? new Date(cursor) : undefined

    // Fetch activities and comments in parallel based on filter
    const includeActivities = typeFilter === 'all' || typeFilter === 'activity'
    const includeComments = typeFilter === 'all' || typeFilter === 'comment'

    const activityFetchLimit = limit + 20
    const [activities, comments] = await Promise.all([
      includeActivities
        ? db.ticketActivity.findMany({
            where: {
              ticketId,
              ...(cursorDate ? { createdAt: { lt: cursorDate } } : {}),
            },
            select: {
              id: true,
              action: true,
              field: true,
              oldValue: true,
              newValue: true,
              groupId: true,
              createdAt: true,
              agentId: true,
              agentName: true,
              deletedUserId: true,
              user: { select: USER_SELECT_SUMMARY },
            },
            orderBy: { createdAt: 'desc' },
            // Fetch extra to allow grouping without losing entries
            take: activityFetchLimit,
          })
        : [],
      includeComments
        ? db.comment.findMany({
            where: {
              ticketId,
              ...(cursorDate ? { createdAt: { lt: cursorDate } } : {}),
            },
            select: {
              id: true,
              content: true,
              createdAt: true,
              updatedAt: true,
              isSystemGenerated: true,
              source: true,
              agentId: true,
              agentName: true,
              deletedAuthorId: true,
              author: { select: USER_SELECT_SUMMARY },
            },
            orderBy: { createdAt: 'desc' },
            take: limit,
          })
        : [],
    ])

    // Track whether the raw activity fetch hit its limit (grouping may collapse entries)
    const activitiesHitLimit = activities.length >= activityFetchLimit

    // Collect all user IDs from assignee changes that need to be resolved
    const userIdsToResolve = new Set<string>()
    for (const activity of activities) {
      if (activity.action === 'assigned' || activity.field === 'assignee') {
        if (activity.oldValue && !activity.oldValue.startsWith('{')) {
          userIdsToResolve.add(activity.oldValue)
        }
        if (activity.newValue && !activity.newValue.startsWith('{')) {
          userIdsToResolve.add(activity.newValue)
        }
      }
    }

    // Fetch all referenced users in a single query
    const resolvedUsers =
      userIdsToResolve.size > 0
        ? await db.user.findMany({
            where: { id: { in: Array.from(userIdsToResolve) } },
            select: USER_SELECT_SUMMARY,
          })
        : []
    const userMap = new Map(resolvedUsers.map((u) => [u.id, u]))

    // The names of deleted users, in one query: who did an entry, who wrote a
    // comment, and anybody named in an assignee change who is no longer a user
    const deletedNames = await loadDeletedUserNames([
      ...activities.map((a) => a.deletedUserId),
      ...comments.map((c) => c.deletedAuthorId),
      ...[...userIdsToResolve].filter((id) => !userMap.has(id)),
    ])

    // Resolve the agents that performed any of these entries
    const liveAgentNames = await loadLiveAgentNames([...activities, ...comments])

    // Group activities by groupId for batched changes
    const groupedActivities = groupActivitiesByGroupId(
      activities.map(({ agentId, agentName, deletedUserId, ...activity }) => ({
        ...activity,
        agent: toAgentSummary({ agentId, agentName }, liveAgentNames),
        deletedUser: toDeletedUserSummary(deletedUserId, deletedNames),
      })),
    )

    // Helper to resolve user ID to user object for assignee changes
    const resolveAssigneeValue = (
      value: string | null,
      action: string,
      field: string | null,
    ): string | UserInfo | DeletedAssignee | null => {
      if (!value) return null
      // Only resolve for assignee changes, and only if value looks like an ID (not JSON)
      if ((action === 'assigned' || field === 'assignee') && !value.startsWith('{')) {
        const user = userMap.get(value)
        if (user) return user
        // Deleted since: the name they had, marked as deleted
        const deletedName = deletedNames.get(value)
        if (deletedName !== undefined) return { id: value, name: deletedName, deleted: true }
        return value // Fallback to the ID string
      }
      return value
    }

    // Merge activities and comments into a unified timeline
    type TimelineEntry = Record<string, unknown>
    const timeline: TimelineEntry[] = []

    for (const activity of groupedActivities) {
      if ('changes' in activity) {
        // Grouped changes - resolve assignee values in each change
        timeline.push({
          type: 'activity_group',
          id: activity.groupId,
          user: activity.user,
          deletedUser: activity.deletedUser,
          agent: activity.agent,
          changes: activity.changes.map((change) => ({
            ...change,
            oldValue: resolveAssigneeValue(change.oldValue, change.action, change.field),
            newValue: resolveAssigneeValue(change.newValue, change.action, change.field),
          })),
          createdAt: activity.createdAt,
        })
      } else {
        // Single activity - resolve assignee values
        timeline.push({
          type: 'activity',
          id: activity.id,
          user: activity.user,
          deletedUser: activity.deletedUser,
          agent: activity.agent,
          action: activity.action,
          field: activity.field,
          oldValue: resolveAssigneeValue(activity.oldValue, activity.action, activity.field),
          newValue: resolveAssigneeValue(activity.newValue, activity.action, activity.field),
          createdAt: activity.createdAt,
        })
      }
    }

    for (const comment of comments) {
      timeline.push({
        type: 'comment',
        id: comment.id,
        user: comment.author,
        deletedUser: toDeletedUserSummary(comment.deletedAuthorId, deletedNames),
        agent: toAgentSummary(comment, liveAgentNames),
        content: comment.content,
        isSystemGenerated: comment.isSystemGenerated,
        source: comment.source,
        isEdited: comment.updatedAt > comment.createdAt,
        createdAt: comment.createdAt,
      })
    }

    // Sort by createdAt descending (newest first)
    timeline.sort(
      (a, b) =>
        new Date(b.createdAt as string).getTime() - new Date(a.createdAt as string).getTime(),
    )

    // Apply limit
    const trimmedTimeline = timeline.slice(0, limit)

    // Determine if there are more entries.
    // Also check activitiesHitLimit: grouping may collapse entries below the limit
    // even though more raw activities exist in the database.
    const hasMore = timeline.length > limit || activitiesHitLimit

    // Next cursor is the createdAt of the last entry
    const nextCursor =
      trimmedTimeline.length > 0
        ? new Date(trimmedTimeline[trimmedTimeline.length - 1].createdAt as string).toISOString()
        : null

    return NextResponse.json({
      entries: trimmedTimeline,
      nextCursor: hasMore ? nextCursor : null,
      hasMore,
    })
  } catch (error) {
    return handleApiError(error, 'fetch ticket activity')
  }
}

// Types for internal grouping
interface ActivityChange {
  action: string
  field: string | null
  oldValue: string | null
  newValue: string | null
}

type UserInfo = {
  id: string
  username: string
  name: string
  avatar: string | null
  avatarColor: string | null
} | null

/** Somebody named in an assignee change whose account was deleted since. */
interface DeletedAssignee {
  id: string
  name: string
  deleted: true
}

interface GroupedActivity {
  groupId: string
  user: UserInfo
  deletedUser: DeletedUserSummary | null
  agent: AgentSummary | null
  changes: ActivityChange[]
  createdAt: Date
}

interface SingleActivity {
  id: string
  action: string
  field: string | null
  oldValue: string | null
  newValue: string | null
  user: UserInfo
  deletedUser: DeletedUserSummary | null
  agent: AgentSummary | null
  createdAt: Date
}

/**
 * Group activities that share the same groupId into batched entries.
 * Activities without a groupId are returned as individual entries.
 */
function groupActivitiesByGroupId(
  activities: {
    id: string
    action: string
    field: string | null
    oldValue: string | null
    newValue: string | null
    groupId: string | null
    createdAt: Date
    user: UserInfo
    deletedUser: DeletedUserSummary | null
    agent: AgentSummary | null
  }[],
): (SingleActivity | GroupedActivity)[] {
  const grouped = new Map<string, typeof activities>()
  const ungrouped: SingleActivity[] = []

  for (const activity of activities) {
    if (activity.groupId) {
      const group = grouped.get(activity.groupId)
      if (group) {
        group.push(activity)
      } else {
        grouped.set(activity.groupId, [activity])
      }
    } else {
      ungrouped.push(activity)
    }
  }

  const result: (SingleActivity | GroupedActivity)[] = [...ungrouped]

  for (const [groupId, groupActivities] of grouped) {
    result.push({
      groupId,
      user: groupActivities[0].user,
      deletedUser: groupActivities[0].deletedUser,
      agent: groupActivities[0].agent,
      changes: groupActivities.map((a) => ({
        action: a.action,
        field: a.field,
        oldValue: a.oldValue,
        newValue: a.newValue,
      })),
      createdAt: groupActivities[0].createdAt,
    })
  }

  return result
}
