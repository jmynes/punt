/**
 * Every /api/... path that no other route handles: 404, as JSON.
 *
 * A catch-all only receives what no route beside it matches, so this shadows
 * nothing: every real route, /api/auth/* (which has a catch-all of its own)
 * and the webhooks keep their handlers, and a real route called with a method
 * it does not implement still answers 405. A request without a session never
 * gets here either: the proxy answers it with 401 first (src/lib/auth.config.ts).
 *
 * Without this file such a request falls through to the app's catch-all page
 * and is answered "200 text/html": a success, to a client that mistyped a
 * path or called an endpoint that no longer exists.
 */

function notFound(): Response {
  return Response.json({ error: 'Not found' }, { status: 404, headers: NO_STORE })
}

const NO_STORE = { 'Cache-Control': 'no-store' }

export const GET = notFound
export const POST = notFound
export const PUT = notFound
export const PATCH = notFound
export const DELETE = notFound
export const OPTIONS = notFound

export function HEAD(): Response {
  return new Response(null, {
    status: 404,
    headers: { ...NO_STORE, 'Content-Type': 'application/json' },
  })
}
