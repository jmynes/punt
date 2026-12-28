import { getCurrentUser } from '@/lib/auth-helpers'
import { isDemoMode } from '@/lib/demo'
import { getUploadRoot, isSafeUploadPath, serveUpload } from '@/lib/serve-upload'
import { canReadUpload } from '@/lib/upload-access'
import { isPublicUploadPath } from '@/lib/upload-paths'

/**
 * Serves uploaded files: every `/uploads/...` URL ends here.
 *
 * `next.config.ts` rewrites `/uploads/:path*` to this route before Next.js
 * looks in `public/`. Without that, a file that was in `public/uploads` when
 * the server started would be sent as a static file to anyone, and only files
 * uploaded later would reach this handler.
 *
 * - Avatars and branding (`/uploads/avatars/*`, `/uploads/branding/*`) are
 *   public: the login page shows the logo, and avatars appear everywhere.
 * - Every other file needs a session or an API key (`X-MCP-API-Key`) of a
 *   user who may read it: see `canReadUpload` in src/lib/upload-access.ts.
 *   No credentials: 401. Not allowed, or no such file: 404, with nothing to
 *   tell the two apart.
 *
 * `/uploads/` is excluded from the auth proxy (src/proxy.ts), so a signed-out
 * request is answered here with a status, never with a redirect to the login
 * page (an `<img>` would receive that page with status 200).
 */

// Reads the filesystem, so it needs the Node.js runtime.
export const runtime = 'nodejs'

type RouteContext = { params: Promise<{ path: string[] }> }

/** An answer that carries nothing and that no cache may keep. */
function refuse(status: 401 | 404): Response {
  return new Response(null, { status, headers: { 'Cache-Control': 'no-store' } })
}

async function handle(request: Request, { params }: RouteContext): Promise<Response> {
  const { path } = await params
  const uploadRoot = getUploadRoot()

  if (isPublicUploadPath(path)) {
    return serveUpload(request, path, uploadRoot)
  }

  // Demo mode stores nothing on the server and has no database to ask
  if (isDemoMode()) return refuse(404)

  const user = await getCurrentUser()
  if (!user?.isActive) return refuse(401)

  // The path is looked up exactly as requested. Anything that could not be a
  // stored path (a parent directory, a separator inside a segment) is refused
  // before the database or the disk is consulted.
  if (!isSafeUploadPath(path)) return refuse(404)
  if (!(await canReadUpload(user, path.join('/')))) return refuse(404)

  const response = await serveUpload(request, path, uploadRoot, { restricted: true })
  // The same 404 whether the file is missing or the caller may not read it
  return response.status === 404 ? refuse(404) : response
}

export const GET = handle
export const HEAD = handle
