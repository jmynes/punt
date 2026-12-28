import { handleApiError } from '@/lib/api-utils'
import { requireAuth } from '@/lib/auth-helpers'
import { projectEvents } from '@/lib/events'
import { createEventStreamResponse } from '@/lib/sse-stream'

/**
 * GET /api/projects/events - Server-Sent Events endpoint for project list
 * changes (create/update/delete) and database operations (wipe, import)
 * Requires authentication. Any signed-in user can open the stream; a project
 * event is delivered only to that project's members and system admins (see
 * `emitProjectEvent` in events.ts), database events to everyone.
 * The stream ends when the user's session is invalidated (see sse-stream.ts)
 */
export async function GET(request: Request) {
  try {
    const user = await requireAuth()

    return createEventStreamResponse({
      request,
      userId: user.id,
      connected: { type: 'connected', userId: user.id },
      subscribe: (send) => [
        projectEvents.subscribeUserStream(user.id, ['projects', 'database'], send),
      ],
    })
  } catch (error) {
    return handleApiError(error, 'establish SSE connection for projects')
  }
}

// Disable body parsing for SSE
export const dynamic = 'force-dynamic'
