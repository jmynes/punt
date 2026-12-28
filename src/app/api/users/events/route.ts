import { requireAuth } from '@/lib/auth-helpers'
import { projectEvents } from '@/lib/events'
import { createEventStreamResponse } from '@/lib/sse-stream'

/**
 * GET /api/users/events - Server-Sent Events endpoint for user profile changes
 * Streams real-time user profile update events to connected clients
 * Requires authentication (any authenticated user can listen)
 * The stream ends when the user's session is invalidated (see sse-stream.ts)
 */
export async function GET(request: Request) {
  try {
    const user = await requireAuth()

    return createEventStreamResponse({
      request,
      userId: user.id,
      connected: { type: 'connected', listenerId: user.id },
      // Global user, branding, settings, member and role events
      subscribe: (send) => [
        projectEvents.subscribeToUsers(send),
        projectEvents.subscribeToBranding(send),
        projectEvents.subscribeToSettings(send),
        projectEvents.subscribeToMembers(send),
        projectEvents.subscribeToRoles(send),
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
    console.error('Failed to establish SSE connection for users:', error)
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    })
  }
}

// Disable body parsing for SSE
export const dynamic = 'force-dynamic'
