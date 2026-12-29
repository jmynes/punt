import { execSync } from 'node:child_process'
import type { NextConfig } from 'next'

// Get git info at build time
// Note: Uses execSync with hardcoded commands (no user input) - safe for build-time use
function getGitInfo() {
  try {
    const commitHash = execSync('git rev-parse HEAD').toString().trim()
    const commitHashShort = execSync('git rev-parse --short HEAD').toString().trim()
    return { commitHash, commitHashShort }
  } catch {
    return { commitHash: 'unknown', commitHashShort: 'unknown' }
  }
}

// Get version from package.json
function getVersion() {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pkg = require('./package.json')
    return pkg.version || 'unknown'
  } catch {
    return 'unknown'
  }
}

const gitInfo = getGitInfo()
const version = getVersion()

const nextConfig: NextConfig = {
  // Support subpath deployments (e.g., example.com/punt/)
  // Set NEXT_PUBLIC_BASE_PATH="/punt" to deploy under a subpath
  ...(process.env.NEXT_PUBLIC_BASE_PATH && { basePath: process.env.NEXT_PUBLIC_BASE_PATH }),
  experimental: {
    // Allow large file uploads via API route handlers and server actions.
    // The default serverActions body limit is 1 MB and the default proxy body
    // limit is 10 MB.  Raising both to 100 MB prevents upload failures for
    // attachments sent through the MCP server or the web UI.
    serverActions: {
      bodySizeLimit: '100mb',
    },
    proxyClientMaxBodySize: 100 * 1024 * 1024, // 100 MB
  },
  env: {
    NEXT_PUBLIC_APP_VERSION: version,
    NEXT_PUBLIC_GIT_COMMIT: gitInfo.commitHash,
    NEXT_PUBLIC_GIT_COMMIT_SHORT: gitInfo.commitHashShort,
    NEXT_PUBLIC_BUILD_TIME: new Date().toISOString(),
  },
  images: {
    // The image optimizer fetches a local URL itself, without the visitor's
    // session, and caches the result publicly: `/_next/image?url=/uploads/...`
    // would hand out any uploaded file. The app does not use next/image, so
    // no local path is allowed (Next.js still adds its own static media).
    localPatterns: [],
  },
  async rewrites() {
    return {
      // Before the filesystem: a file that is in public/uploads when the
      // server starts would otherwise be sent as a static file to anyone.
      // Every /uploads/ request goes through the handler that checks who is
      // asking (src/app/api/uploads/[...path]/route.ts).
      beforeFiles: [{ source: '/uploads/:path*', destination: '/api/uploads/:path*' }],
      afterFiles: [],
      fallback: [],
    }
  },
  async headers() {
    // Uploaded files may be framed by the app itself: the attachment preview
    // shows a PDF in an <object>, which a browser treats like a frame, so
    // DENY would leave it blank. Still never by another site.
    const framedByTheAppOnly = [{ key: 'X-Frame-Options', value: 'SAMEORIGIN' }]
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        ],
      },
      // After the rule for every path: for the same header the last match
      // wins. Both the public address of a file and the route it is rewritten
      // to (see rewrites above).
      { source: '/uploads/:path*', headers: framedByTheAppOnly },
      { source: '/api/uploads/:path*', headers: framedByTheAppOnly },
    ]
  },
}

export default nextConfig
