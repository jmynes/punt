import { NextResponse } from 'next/server'
import { z } from 'zod'
import { handleApiError, notFoundError, validationError } from '@/lib/api-utils'
import { requireSystemAdmin } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { isDemoMode } from '@/lib/demo/demo-config'
import { requireReauth } from '@/lib/reauth'

const eraseSchema = z.object({
  confirmPassword: z.string().optional(),
  totpCode: z.string().optional(),
  isRecoveryCode: z.boolean().optional(),
})

/**
 * DELETE /api/admin/deleted-users/[id] - Erase the record of a deleted account
 *
 * For a privacy request: removes the name, username and email address that
 * were kept when the account was deleted. What the user wrote stays, labelled
 * "Deleted user" with no name. This cannot be undone, and needs the
 * administrator's password (and 2FA code) in the request itself.
 */
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requireSystemAdmin()
    const { id } = await params

    const parsed = eraseSchema.safeParse(await request.json().catch(() => ({})))
    if (!parsed.success) {
      return validationError(parsed)
    }

    if (isDemoMode()) {
      return NextResponse.json({ success: true })
    }

    const { confirmPassword, totpCode, isRecoveryCode } = parsed.data
    const denied = await requireReauth(request, admin, {
      password: confirmPassword,
      totpCode,
      isRecoveryCode,
    })
    if (denied) return denied

    // deleteMany: a record that is already gone is an answer, not an error
    const erased = await db.deletedUser.deleteMany({ where: { id } })
    if (erased.count === 0) {
      return notFoundError('Deleted user record')
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    return handleApiError(error, 'erase deleted user record')
  }
}
