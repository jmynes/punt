import { requireAuth, requireMembership, requireProjectByKey } from '@/lib/auth-helpers'
import { projectEvents } from '@/lib/events'
import { createEventStreamResponse } from '@/lib/sse-stream'

/**
 * GET /api/projects/[projectId]/events - Server-Sent Events endpoint
 * Streams real-time ticket updates to connected clients
 * Requires project membership
 * The stream ends when the user is removed from the project or their session
 * is invalidated (see sse-stream.ts)
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check project membership
    await requireMembership(user.id, projectId)

    // Check connection limits
    if (!projectEvents.canUserConnect(user.id)) {
      return new Response(JSON.stringify({ error: 'Too many connections' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    if (!projectEvents.canProjectAcceptConnection(projectId)) {
      return new Response(JSON.stringify({ error: 'Project connection limit reached' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    // Track connection and get cleanup function
    const cleanupConnection = projectEvents.trackConnection(user.id, projectId)

    return createEventStreamResponse({
      request,
      userId: user.id,
      projectId,
      connected: { type: 'connected', userId: user.id },
      // Project events (tickets, labels, roles, sprints, and columns)
      subscribe: (send) => [projectEvents.subscribeToProject(projectId, send)],
      onClose: cleanupConnection,
    })
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === 'Unauthorized') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (error.message.startsWith('Forbidden:')) {
        return new Response(JSON.stringify({ error: error.message }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        })
      }
    }
    console.error('Failed to establish SSE connection:', error)
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    })
  }
}

// Disable body parsing for SSE
export const dynamic = 'force-dynamic'
