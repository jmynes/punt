import { NextResponse } from 'next/server'
import { z } from 'zod'
import { loadLiveAgentNames, withAgentSummary } from '@/lib/agent-attribution'
import { handleApiError, notFoundError, validationError } from '@/lib/api-utils'
import { agentColumns } from '@/lib/audit'
import { requireAuth, requireMembership, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { loadDeletedUserNames, withDeletedAuthor } from '@/lib/deleted-users'
import { projectEvents } from '@/lib/events'
import { USER_SELECT_SUMMARY } from '@/lib/prisma-selects'
import { claimEmbeddedUploads } from '@/lib/upload-access'

const createCommentSchema = z.object({
  content: z.string().min(1, 'Comment content is required'),
  isSystemGenerated: z.boolean().optional().default(false),
  source: z.string().optional(),
})

/**
 * GET /api/projects/[projectId]/tickets/[ticketId]/comments
 * Get all comments for a ticket
 * Requires project membership
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ projectId: string; ticketId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, ticketId } = await params
    const projectId = await requireProjectByKey(projectKey)

    await requireMembership(user.id, projectId)

    // Verify ticket exists and belongs to project
    const ticket = await db.ticket.findFirst({
      where: { id: ticketId, projectId },
      select: { id: true },
    })

    if (!ticket) {
      return notFoundError('Ticket')
    }

    const comments = await db.comment.findMany({
      where: { ticketId },
      include: {
        author: {
          select: USER_SELECT_SUMMARY,
        },
      },
      orderBy: { createdAt: 'asc' },
    })

    const liveAgentNames = await loadLiveAgentNames(comments)
    // A comment whose author was deleted says who that was, by name only
    const deletedNames = await loadDeletedUserNames(comments.map((c) => c.deletedAuthorId))

    return NextResponse.json(
      comments.map((c) => withDeletedAuthor(withAgentSummary(c, liveAgentNames), deletedNames)),
    )
  } catch (error) {
    return handleApiError(error, 'fetch comments')
  }
}

/**
 * POST /api/projects/[projectId]/tickets/[ticketId]/comments
 * Add a comment to a ticket
 * Requires project membership
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ projectId: string; ticketId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, ticketId } = await params
    const projectId = await requireProjectByKey(projectKey)

    await requireMembership(user.id, projectId)

    // Verify ticket exists and belongs to project
    const ticket = await db.ticket.findFirst({
      where: { id: ticketId, projectId },
      select: { id: true },
    })

    if (!ticket) {
      return notFoundError('Ticket')
    }

    const body = await request.json()
    const parsed = createCommentSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    const { content, isSystemGenerated, source } = parsed.data

    const comment = await db.$transaction(async (tx) => {
      // A file the author uploaded without a project and embeds here becomes
      // this project's: the people who can read the comment can open it
      await claimEmbeddedUploads(tx, content, user.id, projectId)

      return tx.comment.create({
        data: {
          content,
          isSystemGenerated,
          source,
          ticketId,
          authorId: user.id,
          // Taken from the authenticated request only, never from the body
          ...agentColumns(user),
        },
        include: {
          author: {
            select: USER_SELECT_SUMMARY,
          },
        },
      })
    })

    // Emit SSE event so other clients refresh the ticket
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitTicketEvent({
      type: 'ticket.updated',
      projectId,
      ticketId,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json(withDeletedAuthor(withAgentSummary(comment), new Map()), {
      status: 201,
    })
  } catch (error) {
    return handleApiError(error, 'create comment')
  }
}
