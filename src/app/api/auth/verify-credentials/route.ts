import { NextResponse } from 'next/server'
import { isApiError } from '@/lib/api-errors'
import { handleApiError } from '@/lib/api-utils'
import { requireSystemAdmin } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { loggableError } from '@/lib/loggable-error'
import { requireReauth } from '@/lib/reauth'

export async function POST(request: Request) {
  try {
    // Require admin authentication
    const currentUser = await requireSystemAdmin()

    const body = await request.json()
    const { username, password } = body

    if (!password) {
      return NextResponse.json({ error: 'Password is required' }, { status: 400 })
    }

    // If username is provided, verify it matches the current user
    if (username) {
      const user = await db.user.findUnique({
        where: { id: currentUser.id },
        select: { username: true },
      })
      if (!user || String(username).toLowerCase() !== user.username.toLowerCase()) {
        return NextResponse.json({ error: 'Username does not match your account' }, { status: 401 })
      }
    }

    // Verify the password, with the limit on wrong guesses that every
    // password confirmation shares. This answer authorises nothing by itself,
    // so no second factor is asked for (and no code is used up).
    const denied = await requireReauth(request, currentUser, { password }, { secondFactor: false })
    if (denied) return denied

    return NextResponse.json({ verified: true })
  } catch (error) {
    if (isApiError(error)) return handleApiError(error, 'verify credentials')
    console.error('Verify credentials error:', loggableError(error))
    return NextResponse.json({ error: 'Failed to verify credentials' }, { status: 500 })
  }
}
