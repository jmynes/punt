import { getUploadRoot, serveUpload } from '@/lib/serve-upload'

/**
 * Serves uploaded files (attachments, avatars, branding) at request time.
 *
 * `next start` only serves the files that were in `public/` when the server
 * started. Those still take precedence over this route; anything uploaded
 * afterwards falls through to here, so stored `/uploads/...` URLs keep
 * working without a restart.
 *
 * Like the static files it backs up, this path is excluded from the auth
 * proxy (see src/proxy.ts): uploads are reachable by URL without a session.
 */

// Reads the filesystem, so it needs the Node.js runtime.
export const runtime = 'nodejs'

type RouteContext = { params: Promise<{ path: string[] }> }

async function handle(request: Request, { params }: RouteContext): Promise<Response> {
  const { path } = await params
  return serveUpload(request, path, getUploadRoot())
}

export const GET = handle
export const HEAD = handle
