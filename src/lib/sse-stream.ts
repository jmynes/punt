import { projectEvents } from '@/lib/events'

/** Interval between keepalive comments (prevents proxy and browser timeouts) */
const KEEPALIVE_INTERVAL_MS = 30000

interface EventStreamOptions {
  /** The request being answered; its abort signal ends the stream */
  request: Request
  /** The user the stream is opened for (access was checked for this user) */
  userId: string
  /** Set for a per-project stream: the project whose membership was checked */
  projectId?: string
  /** First event on the stream, sent as soon as it opens */
  connected: Record<string, unknown>
  /**
   * Subscribe to the channels this stream carries, passing every event to
   * `send`. Returns the unsubscribe functions.
   */
  subscribe: (send: (event: unknown) => void) => Array<() => void>
  /** Extra cleanup when the stream ends (e.g. release a connection slot) */
  onClose?: () => void
}

/**
 * Build the Server-Sent Events response shared by the events routes.
 *
 * Access is checked by the route before this is called, once. The stream is
 * registered with `projectEvents` under its user (and project) so that it can
 * be ended when that access is taken away: see `closeUserStreams` and the
 * `emitMemberEvent` / `emitUserEvent` calls that trigger it. Ending is
 * synchronous: once closed, nothing more is delivered, however long the
 * connection itself takes to go away.
 */
export function createEventStreamResponse({
  request,
  userId,
  projectId,
  connected,
  subscribe,
  onClose,
}: EventStreamOptions): Response {
  const encoder = new TextEncoder()
  let closed = false
  let close = () => {
    closed = true
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: unknown) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
        } catch {
          // Stream may be closed, ignore
        }
      }

      // Send initial connection event
      send(connected)

      const unsubscribers = subscribe(send)

      // Send keepalive comment every 30 seconds to prevent timeout
      const keepaliveInterval = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(`: keepalive\n\n`))
        } catch {
          // Stream may be closed, ignore
        }
      }, KEEPALIVE_INTERVAL_MS)

      let unregister = () => {}

      // Runs once, whichever comes first: the client disconnects, the reader
      // cancels, or the user's access is revoked
      close = () => {
        if (closed) return
        closed = true
        for (const unsubscribe of unsubscribers) unsubscribe()
        clearInterval(keepaliveInterval)
        unregister()
        onClose?.()
        try {
          controller.close()
        } catch {
          // Already closed
        }
      }

      unregister = projectEvents.registerStream({ userId, projectId, close: () => close() })

      // Cleanup on client disconnect
      if (request.signal.aborted) {
        close()
      } else {
        request.signal.addEventListener('abort', () => close())
      }
    },
    cancel() {
      close()
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // Disable nginx buffering
    },
  })
}
