import { NextResponse } from 'next/server'
import { z } from 'zod'
import { handleApiError, validationError } from '@/lib/api-utils'
import { requireAuth } from '@/lib/auth-helpers'
import { isDemoMode } from '@/lib/demo/demo-config'
import { issueReauthGrant, REAUTH_PURPOSES } from '@/lib/reauth'

const reauthSchema = z.object({
  password: z.string().min(1, 'Password is required'),
  totpCode: z.string().optional(),
  isRecoveryCode: z.boolean().optional(),
  purpose: z.enum(REAUTH_PURPOSES),
})

/**
 * POST /api/me/reauth - Confirm the password (and second factor) once, for a
 * batch of sensitive actions.
 *
 * On success the response sets a short-lived grant cookie (see reauth.ts). The
 * routes that name the grant's purpose accept it in place of credentials until
 * it expires. It is bound to this user and this browser session.
 *
 * Purposes:
 * - `admin-users` (system admins only): enable/disable users and make/remove
 *   system admins, including bulk changes and their undo/redo.
 * - `2fa-setup`: switch two-factor authentication on (the two requests of the
 *   setup: issue the secret, then confirm it with a code).
 */
export async function POST(request: Request) {
  try {
    const user = await requireAuth()

    // Demo mode asks for no confirmation anywhere, so there is nothing to grant
    if (isDemoMode()) {
      return NextResponse.json({ success: true })
    }

    const parsed = reauthSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) {
      return validationError(parsed)
    }
    const { password, totpCode, isRecoveryCode, purpose } = parsed.data

    if (purpose === 'admin-users' && !user.isSystemAdmin) {
      return NextResponse.json({ error: 'Forbidden: System admin required' }, { status: 403 })
    }

    return await issueReauthGrant(request, user, { password, totpCode, isRecoveryCode }, purpose)
  } catch (error) {
    return handleApiError(error, 'confirm credentials')
  }
}
