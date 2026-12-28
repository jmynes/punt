import { handleApiError } from '@/lib/api-utils'
import { requireAuth } from '@/lib/auth-helpers'
import { projectEvents } from '@/lib/events'
import { createEventStreamResponse } from '@/lib/sse-stream'

/**
 * GET /api/users/events - Server-Sent Events endpoint for user, member, role,
 * agent, settings and branding events
 * Requires authentication. Any signed-in user can open the stream; each event
 * is delivered only to the users who may know about it (see `publish` in
 * events.ts for the audience of each kind).
 * The stream ends when the user's session is invalidated (see sse-stream.ts)
 */
export async function GET(request: Request) {
  try {
    const user = await requireAuth()

    return createEventStreamResponse({
      request,
      userId: user.id,
      connected: { type: 'connected', listenerId: user.id },
      subscribe: (send) => [
        projectEvents.subscribeUserStream(
          user.id,
          ['users', 'branding', 'settings', 'members', 'roles'],
          send,
        ),
      ],
    })
  } catch (error) {
    return handleApiError(error, 'establish SSE connection for users')
  }
}

// Disable body parsing for SSE
export const dynamic = 'force-dynamic'
