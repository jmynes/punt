import { NextResponse } from 'next/server'
import { handleApiError } from '@/lib/api-utils'
import { requireAuth } from '@/lib/auth-helpers'

export interface LocalVersionInfo {
  version: string
  commit: string
  commitShort: string
  buildTime: string | null
}

/**
 * GET /api/version
 * Returns local version info to a signed-in user or a valid API key.
 *
 * Nothing public reads it (its one caller is the admin Repository page). The
 * proxy passes any request with an API-key header on without checking the
 * key, so the check has to be made here.
 */
export async function GET() {
  try {
    await requireAuth()

    const versionInfo: LocalVersionInfo = {
      version: process.env.NEXT_PUBLIC_APP_VERSION || 'unknown',
      commit: process.env.NEXT_PUBLIC_GIT_COMMIT || 'unknown',
      commitShort: process.env.NEXT_PUBLIC_GIT_COMMIT_SHORT || 'unknown',
      buildTime: process.env.NEXT_PUBLIC_BUILD_TIME || null,
    }

    return NextResponse.json(versionInfo)
  } catch (error) {
    return handleApiError(error, 'fetch version info')
  }
}
