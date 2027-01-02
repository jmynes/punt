import NextAuth, { CredentialsSignin } from 'next-auth'
import Credentials from 'next-auth/providers/credentials'
import { z } from 'zod'
import { authConfig } from '@/lib/auth.config'
import { equalsIgnoreCase } from '@/lib/case-insensitive'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { loggableError } from '@/lib/loggable-error'
import { verifyPassword } from '@/lib/password'
import { clearRateLimit, consumeRateLimit, getClientIp } from '@/lib/rate-limit'
import { verifyAndConsumeSecondFactor } from '@/lib/second-factor'
import {
  isSessionCurrent,
  type SessionRenewal,
  takeSessionRenewal,
  withSessionRenewal,
} from '@/lib/session-renewal'
import { revokeSession, SESSION_MAX_AGE_SECONDS, sessionIdentityOf } from '@/lib/session-revocation'
import { loadSessionUser } from '@/lib/session-user'

const loginSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
  totpCode: z.string().optional(),
  isRecoveryCode: z.string().optional(), // "true" or undefined (credentials are always strings)
})

/**
 * Thrown by authorize() when a sign-in attempt is refused by the rate limit.
 * Unlike a plain Error, Auth.js passes the `code` of a CredentialsSignin on to
 * the client, so the login form can say "too many attempts".
 */
class SignInRateLimited extends CredentialsSignin {
  code = 'rate_limited'
}

const nextAuth = NextAuth({
  ...authConfig,
  // Note: PrismaAdapter removed - not needed for credentials + JWT strategy
  // The adapter is only required for OAuth providers or database sessions
  session: { strategy: 'jwt', maxAge: SESSION_MAX_AGE_SECONDS },
  events: {
    /**
     * Signing out ends the session on the server too: it is recorded as
     * revoked, so a copy of its cookie is refused from now on, and the event
     * streams opened with it are closed. Auth.js calls this with the decoded
     * cookie of the request that signs out (after its CSRF check), before it
     * clears the cookie.
     */
    async signOut(message) {
      const session = sessionIdentityOf('token' in message ? message.token : null)
      if (!session) return
      await revokeSession(session)
      // Streams are checked only when they open: close the user's, and those
      // of their other sessions reconnect and are checked again
      projectEvents.closeUserStreams(session.userId)
    },
  },
  providers: [
    Credentials({
      name: 'credentials',
      credentials: {
        username: { label: 'Username', type: 'text' },
        password: { label: 'Password', type: 'password' },
        totpCode: { label: 'TOTP Code', type: 'text' },
        isRecoveryCode: { label: 'Is Recovery Code', type: 'text' },
      },
      async authorize(credentials, request) {
        const parsed = loginSchema.safeParse(credentials)

        if (!parsed.success) {
          return null
        }

        const { username, password, totpCode, isRecoveryCode } = parsed.data

        // Normalize username to NFC form for consistent matching
        // Registration also normalizes to NFC, so this ensures login works
        // regardless of which Unicode form the client sends
        const normalizedUsername = username.normalize('NFC')

        const user = await db.user.findFirst({
          where: { username: equalsIgnoreCase(normalizedUsername) },
        })

        // The login form asks /api/auth/check-2fa and /api/auth/2fa/verify first,
        // and those are rate limited, but nothing makes a client go through them:
        // this callback can be posted to directly. So the same limits are
        // enforced here, on the same counters (same key: the username if the
        // account exists, otherwise the client), counting failures only. A slot
        // is taken before anything is checked and given back once the attempt
        // turns out not to be a failed guess, so the form's own sequence
        // (pre-check, then this) is never counted twice.
        const loginLimit = await consumeRateLimit(
          user ? user.username : getClientIp(request),
          'auth/login',
          { countOnly: 'failures' },
        )
        if (!loginLimit.allowed) {
          throw new SignInRateLimited()
        }

        if (!user || !user.passwordHash) {
          return null
        }

        // Check if user is active
        if (!user.isActive) {
          return null
        }

        const isValidPassword = await verifyPassword(password, user.passwordHash)

        if (!isValidPassword) {
          return null
        }

        // The password is right: not a failed attempt
        await loginLimit.refund()

        // Check if 2FA is enabled
        if (user.totpEnabled && user.totpSecret) {
          // If no TOTP code provided, signal that 2FA is required
          if (!totpCode) {
            // Throw a specific error that the client can detect
            throw new Error('2FA_REQUIRED')
          }

          const codeLimit = await consumeRateLimit(user.username, 'auth/2fa', {
            countOnly: 'failures',
          })
          if (!codeLimit.allowed) {
            throw new SignInRateLimited()
          }

          // This is the only step of a sign-in that uses a code up: the
          // /api/auth/2fa/verify pre-check only looks. Verifying and consuming
          // are one atomic step, so concurrent sign-ins with the same code
          // cannot both succeed.
          const useRecoveryCode = isRecoveryCode === 'true'
          const secondFactor = await verifyAndConsumeSecondFactor(
            user.id,
            useRecoveryCode ? totpCode.toUpperCase().trim() : totpCode,
            useRecoveryCode ? 'recovery' : 'totp',
          )

          if (!secondFactor.ok) {
            switch (secondFactor.reason) {
              case 'replayed':
                // A correct code presented again is not a guess
                await codeLimit.refund()
                throw new Error('2FA_CODE_ALREADY_USED')
              case 'no-recovery-codes':
              case 'not-enabled':
                // Nothing to guess at
                await codeLimit.refund()
                return null
              default:
                // A wrong code, or one that is not even six digits: counted
                throw new Error('INVALID_2FA_CODE')
            }
          }

          await codeLimit.refund()
        }

        // Update last login timestamp
        await db.user.update({
          where: { id: user.id },
          data: { lastLoginAt: new Date() },
        })

        // Clear rate limits on successful login
        await clearRateLimit(user.username, 'auth/login')
        await clearRateLimit(user.username, 'auth/2fa')

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          image: user.avatar,
          // What the password was verified against, for the jwt callback: a
          // password change that commits after this point must not leave the
          // session being signed in here valid. 0 stands for "never changed".
          passwordChangedAt: user.passwordChangedAt?.getTime() ?? 0,
        }
      },
    }),
  ],
  callbacks: {
    ...authConfig.callbacks,
    async jwt({ token, user, trigger }) {
      if (user) {
        token.id = user.id
        // Set at sign-in, and moved only when the server renews this session
        // (below). Session invalidation compares against this instead of `iat`:
        // Auth.js re-encodes the session cookie with a fresh `iat` on every
        // response (the proxy does so without looking at the database), so
        // `iat` says nothing about when the credentials were last checked.
        token.signedInAt = Date.now()
        // The passwordChangedAt of the row authorize() verified the password
        // against (0 for "never changed"). `signedInAt` alone cannot tell when a
        // password change commits between authorize() and this callback: such a
        // session is stamped later than the change although it was
        // authenticated with the old password.
        if (typeof user.passwordChangedAt === 'number') {
          token.passwordChangedAt = user.passwordChangedAt
        }
      } else if (token.invalidated) {
        // Once invalidated, a token is never looked up and repopulated again
        return token
      }

      // Fetch additional user data
      if (token.id) {
        // One read: the user, and whether this session has signed out
        const { user: dbUser, revoked } = await loadSessionUser(
          token.id as string,
          typeof token.signedInAt === 'number' ? token.signedInAt : null,
        )

        if (!dbUser) {
          // User no longer exists (e.g., after database wipe), invalidate session
          return { ...token, id: undefined, invalidated: true }
        }

        if (!dbUser.isActive) {
          // User is deactivated, invalidate session
          return { ...token, id: undefined, invalidated: true }
        }

        if (revoked) {
          // This session signed out (session-revocation.ts): a copy of its
          // cookie is not a session
          return { ...token, id: undefined, invalidated: true }
        }

        // Invalidate sessions that no longer match the user's passwordChangedAt
        // (see isSessionCurrent for the rules).
        const passwordChangedAt = dbUser.passwordChangedAt?.getTime() ?? 0
        if (!isSessionCurrent(token, passwordChangedAt)) {
          // One exception: the request that switched two-factor authentication
          // on or off signed out every session, and has its own re-issued. That
          // is decided on the server (renewCurrentSession below puts a renewal
          // in scope for one call of this callback). `trigger` is 'update' for
          // a client's POST /api/auth/session too, but no request can create
          // the scope, and what the client sends as `session` is never read.
          const renewal = trigger === 'update' ? takeSessionRenewal(token, passwordChangedAt) : null
          if (!renewal) {
            // Return empty token to force re-authentication
            return { ...token, id: undefined, invalidated: true }
          }
          token.signedInAt = Math.max(Date.now(), renewal.to)
          token.passwordChangedAt = renewal.to
        }

        token.name = dbUser.name
        token.email = dbUser.email
        token.username = dbUser.username
        token.isSystemAdmin = dbUser.isSystemAdmin
        token.avatar = dbUser.avatar
        token.avatarColor = dbUser.avatarColor
      }

      return token
    },
    async session({ session, token }) {
      // If token was invalidated (password changed or user deactivated), clear session
      if (token.invalidated || !token.id) {
        // Return session with null user to trigger re-authentication
        session.user = null as unknown as typeof session.user
        return session
      }

      if (token && session.user) {
        session.user.id = token.id as string
        session.user.username = token.username as string
        session.user.isSystemAdmin = token.isSystemAdmin as boolean
        session.user.avatar = token.avatar as string | null
        session.user.avatarColor = token.avatarColor as string | null
        // When this session signed in: it identifies the session among the
        // user's sessions, so a re-auth grant can be bound to it (see
        // getSessionBinding in auth-helpers.ts). Not a secret.
        if (typeof token.signedInAt === 'number') {
          session.signedInAt = token.signedInAt
        }
      }

      return session
    },
  },
})

export const { handlers, auth, signIn, signOut } = nextAuth

/**
 * Re-issue the session cookie of the request being handled, after that request
 * signed out all of the user's sessions with `updateUserAndEndOtherSessions()`.
 * Call it from the route handler, with the renewal that function returned.
 *
 * Auth.js runs the jwt callback on the cookie this request carries and sets
 * the result on the response. Only that one cookie is renewed, only if it was
 * valid immediately before the change, and only within this call: see
 * session-renewal.ts for why a client cannot do the same.
 *
 * Never throws. The change is committed by now, so if the cookie cannot be
 * re-issued (a request authenticated by an API key has none) the caller's
 * session is simply signed out with the others.
 */
export async function renewCurrentSession(renewal: SessionRenewal): Promise<void> {
  try {
    await withSessionRenewal(renewal, () => nextAuth.unstable_update({}))
  } catch (error) {
    console.warn('Could not renew the session after signing out the others:', loggableError(error))
  }
}

// Type augmentation for Auth.js
declare module 'next-auth' {
  interface Session {
    /** Epoch ms of the sign-in this session comes from. Absent on sessions older than the claim. */
    signedInAt?: number
    user: {
      id: string
      username: string
      email: string | null
      name: string
      image?: string | null
      isSystemAdmin: boolean
      avatar: string | null
      avatarColor: string | null
    }
  }

  interface User {
    /** Set by authorize(): epoch ms of the passwordChangedAt the password was verified against, 0 if never changed. */
    passwordChangedAt?: number
    username?: string
    isSystemAdmin?: boolean
    avatar?: string | null
    avatarColor?: string | null
  }
}
