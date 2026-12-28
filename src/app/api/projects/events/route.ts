import { requireAuth } from '@/lib/auth-helpers'
import { projectEvents } from '@/lib/events'
import { createEventStreamResponse } from '@/lib/sse-stream'

/**
 * GET /api/projects/events - Server-Sent Events endpoint for project list changes
 * Streams real-time project create/update/delete events to connected clients
 * Requires authentication (any authenticated user can listen)
 * The stream ends when the user's session is invalidated (see sse-stream.ts)
 */
export async function GET(request: Request) {
  try {
    const user = await requireAuth()

    return createEventStreamResponse({
      request,
      userId: user.id,
      connected: { type: 'connected', userId: user.id },
      // Global project events and database events (wipe operations)
      subscribe: (send) => [
        projectEvents.subscribeToProjects(send),
        projectEvents.subscribeToDatabase(send),
      ],
    })
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === 'Unauthorized') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        })
      }
    }
    console.error('Failed to establish SSE connection for projects:', error)
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    })
  }
}

// Disable body parsing for SSE
export const dynamic = 'force-dynamic'
