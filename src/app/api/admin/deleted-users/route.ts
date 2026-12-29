import { NextResponse } from 'next/server'
import { handleApiError } from '@/lib/api-utils'
import { requireSystemAdmin } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { toDeletedUserRecord } from '@/lib/deleted-users'
import { isDemoMode } from '@/lib/demo/demo-config'

/**
 * GET /api/admin/deleted-users - The records of deleted accounts
 *
 * System administrators only: this is the one place the username and email
 * address of a deleted user are returned. Newest deletion first.
 */
export async function GET() {
  try {
    await requireSystemAdmin()

    if (isDemoMode()) {
      return NextResponse.json([])
    }

    const records = await db.deletedUser.findMany({ orderBy: { deletedAt: 'desc' } })
    return NextResponse.json(records.map(toDeletedUserRecord))
  } catch (error) {
    return handleApiError(error, 'list deleted users')
  }
}
