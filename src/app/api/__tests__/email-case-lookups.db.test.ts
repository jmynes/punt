/**
 * An account is found by its email address in whatever case the address is
 * typed, as it is found by its username. The address is stored as the user
 * wrote it ("Bob@Example.com"), so a lookup that lowercases the input and
 * compares exactly never finds it: a password reset for that address sent no
 * mail.
 *
 * Real test database and real handlers; the session, the rate limiter and the
 * mail transport are mocked.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { hashSync } from 'bcryptjs'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const OWNER = 'emailcase-owner'
const OTHER = 'emailcase-other'
const PASSWORD = 'Email-Case-Password-1'
/** Every user these tests create has a username and an email starting with this */
const PREFIX = 'emailcase'
/** How the owner's address is stored */
const STORED = `${PREFIX}.Bob@Example.com`

const { sessionUser, sendPasswordResetEmail, sendVerificationEmail } = vi.hoisted(() => ({
  sessionUser: { store: null as AsyncLocalStorage<string> | null },
  sendPasswordResetEmail: vi.fn(async () => ({ success: true })),
  sendVerificationEmail: vi.fn(async () => ({ success: true })),
}))
sessionUser.store = new AsyncLocalStorage<string>()

vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => ({ user: { id: sessionUser.store?.getStore() ?? 'emailcase-other' } })),
}))
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers()),
}))
vi.mock('@/lib/rate-limit', () => ({
  consumeRateLimit: vi.fn(async () => ({
    allowed: true,
    remaining: 99,
    resetAt: new Date(),
    // The password confirmation gives its slot back when the password is right
    refund: async () => {},
  })),
  getClientIp: vi.fn(() => '127.0.0.1'),
}))
vi.mock('@/lib/email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email')>()),
  isEmailFeatureEnabled: vi.fn(async () => true),
  sendPasswordResetEmail,
  sendVerificationEmail,
}))

import { generateToken, hashToken } from '@/lib/email'
import { POST as FORGOT_PASSWORD } from '../auth/forgot-password/route'
import { POST as REGISTER } from '../auth/register/route'
import { POST as SEND_VERIFICATION } from '../auth/send-verification/route'
import { POST as VERIFY_EMAIL } from '../auth/verify-email/route'
import { PATCH as ME_EMAIL_PATCH } from '../me/email/route'

type Result = { status: number; body: Record<string, unknown> }

function jsonRequest(method: string, body: unknown) {
  return new Request('http://localhost/api/x', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function read(response: Response): Promise<Result> {
  return { status: response.status, body: await response.json() }
}

const as = <T>(userId: string, run: () => Promise<T>) =>
  sessionUser.store?.run(userId, run) as Promise<T>

async function cleanup() {
  await db.user.deleteMany({
    where: {
      OR: [
        { username: { startsWith: PREFIX, mode: 'insensitive' } },
        { email: { startsWith: PREFIX, mode: 'insensitive' } },
      ],
    },
  })
}

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })

describe('an account is found by its email address in any case', () => {
  beforeAll(cleanup)

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await cleanup()
    const passwordHash = hashSync(PASSWORD, 4)
    await db.user.createMany({
      data: [
        { id: OWNER, username: OWNER, name: 'Bob', passwordHash, email: STORED },
        { id: OTHER, username: OTHER, name: 'Other', passwordHash },
      ],
    })
  })

  afterAll(cleanup)

  describe('POST /api/auth/forgot-password', () => {
    it.each([
      ['as it was registered', STORED],
      ['in lower case', STORED.toLowerCase()],
      ['in upper case', STORED.toUpperCase()],
    ])('sends the reset mail for the address %s', async (_label, typed) => {
      const result = await FORGOT_PASSWORD(jsonRequest('POST', { email: typed })).then(read)

      expect(result.status).toBe(200)
      expect(await db.passwordResetToken.count({ where: { userId: OWNER } })).toBe(1)
      // To the address on the account, not the spelling that was typed
      expect(sendPasswordResetEmail).toHaveBeenCalledTimes(1)
      expect(sendPasswordResetEmail).toHaveBeenCalledWith(STORED, expect.anything())
    })

    it('does not read "_" in the typed address as "any character"', async () => {
      await db.user.update({ where: { id: OTHER }, data: { email: `${PREFIX}aXb@example.com` } })

      const result = await FORGOT_PASSWORD(
        jsonRequest('POST', { email: `${PREFIX}a_b@example.com` }),
      ).then(read)

      expect(result.status).toBe(200)
      expect(await db.passwordResetToken.count()).toBe(0)
      expect(sendPasswordResetEmail).not.toHaveBeenCalled()
    })

    it('finds an address that contains "_" itself', async () => {
      await db.user.update({ where: { id: OTHER }, data: { email: `${PREFIX}_J_Doe@example.com` } })

      await FORGOT_PASSWORD(jsonRequest('POST', { email: `${PREFIX}_j_doe@EXAMPLE.com` }))

      expect(await db.passwordResetToken.count({ where: { userId: OTHER } })).toBe(1)
    })
  })

  it('POST /api/auth/register: an address taken in another case is refused as an email', async () => {
    const result = await REGISTER(
      jsonRequest('POST', {
        username: `${PREFIX}-newcomer`,
        name: 'Newcomer',
        email: STORED.toLowerCase(),
        password: PASSWORD,
      }),
    ).then(read)

    expect(result).toEqual({
      status: 400,
      body: { error: 'An account with this email already exists' },
    })
  })

  describe('PATCH /api/me/email', () => {
    it('refuses an address another account has in another case, before writing', async () => {
      const update = vi.spyOn(db.user, 'update')

      const result = await as(OTHER, () =>
        ME_EMAIL_PATCH(jsonRequest('PATCH', { email: STORED.toUpperCase(), password: PASSWORD })),
      ).then(read)

      expect(result).toEqual({ status: 400, body: { error: 'Email already in use' } })
      expect(update).not.toHaveBeenCalled()
      update.mockRestore()
    })

    it('lets a user change the case of their own address', async () => {
      const result = await as(OWNER, () =>
        ME_EMAIL_PATCH(jsonRequest('PATCH', { email: STORED.toLowerCase(), password: PASSWORD })),
      ).then(read)

      expect(result.status).toBe(200)
      expect((await db.user.findUnique({ where: { id: OWNER } }))?.email).toBe(STORED.toLowerCase())
    })
  })

  describe('POST /api/auth/send-verification', () => {
    it('sends no verification mail for an address another account has in another case', async () => {
      const result = await as(OTHER, () =>
        SEND_VERIFICATION(jsonRequest('POST', { email: STORED.toLowerCase() })),
      ).then(read)

      expect(result).toEqual({ status: 400, body: { error: 'Email address is already in use' } })
      expect(sendVerificationEmail).not.toHaveBeenCalled()
      expect(await db.emailVerificationToken.count({ where: { userId: OTHER } })).toBe(0)
    })

    it('verifies the case-changed spelling of the own address', async () => {
      const result = await as(OWNER, () =>
        SEND_VERIFICATION(jsonRequest('POST', { email: STORED.toLowerCase() })),
      ).then(read)

      expect(result.status).toBe(200)
      expect(sendVerificationEmail).toHaveBeenCalledWith(STORED.toLowerCase(), expect.anything())
    })
  })

  describe('POST /api/auth/verify-email', () => {
    async function tokenFor(userId: string, email: string) {
      const token = generateToken()
      await db.emailVerificationToken.create({
        data: { tokenHash: hashToken(token), userId, email, expiresAt: new Date(Date.now() + 6e4) },
      })
      return token
    }

    it('refuses an address another account has in another case, before writing', async () => {
      const token = await tokenFor(OTHER, STORED.toLowerCase())
      const transaction = vi.spyOn(db, '$transaction')

      const result = await VERIFY_EMAIL(jsonRequest('POST', { token })).then(read)

      expect(result).toEqual({ status: 400, body: { error: 'Email address is already in use' } })
      expect(transaction).not.toHaveBeenCalled()
      transaction.mockRestore()
    })

    it('confirms the case-changed spelling of the own address', async () => {
      const token = await tokenFor(OWNER, STORED.toLowerCase())

      const result = await VERIFY_EMAIL(jsonRequest('POST', { token })).then(read)

      expect(result.status).toBe(200)
      expect((await db.user.findUnique({ where: { id: OWNER } }))?.email).toBe(STORED.toLowerCase())
    })
  })
})
