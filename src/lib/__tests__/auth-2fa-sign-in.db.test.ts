/**
 * Integration tests for signing in with two-factor authentication (real test database).
 *
 * The login form makes two calls with the same code: a pre-check
 * (POST /api/auth/2fa/verify, for readable error messages) and then the
 * credentials sign-in, which runs authorize() in src/lib/auth.ts. These tests
 * drive both, in that order, the way the form does.
 */

import bcrypt from 'bcryptjs'
import { generateSync } from 'otplib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Credentials = {
  username: string
  password: string
  totpCode?: string
  isRecoveryCode?: string
}
type AuthorizedUser = { id: string; passwordChangedAt?: number }
type Authorize = (credentials: Credentials, request: Request) => Promise<AuthorizedUser | null>
type Token = Record<string, unknown>
type JwtCallback = (params: { token: Token; user?: AuthorizedUser }) => Promise<Token>
type AuthConfig = { providers: Array<{ authorize: unknown }>; callbacks: { jwt: unknown } }

// next-auth is replaced by a stub that hands back the config it was given, so
// the real authorize() can be called without a running server.
const nextAuth = vi.hoisted(() => ({
  config: null as AuthConfig | null,
}))

vi.mock('next-auth', () => {
  // Stands in for the Auth.js error whose `code` reaches the login form.
  class CredentialsSignin extends Error {
    code = 'credentials'
  }
  return {
    CredentialsSignin,
    default: (config: AuthConfig) => {
      nextAuth.config = config
      return { handlers: {}, auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }
    },
  }
})

vi.mock('next-auth/providers/credentials', () => ({
  default: (options: unknown) => options,
}))

// Lets a test hold every recovery-code check until all the concurrent sign-ins
// have read the stored codes, so each one decides against the same snapshot.
const recoveryCheck = vi.hoisted(() => ({
  afterVerify: null as (() => Promise<void>) | null,
}))

vi.mock('@/lib/totp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/totp')>()
  return {
    ...actual,
    verifyRecoveryCode: async (code: string, hashedCodes: unknown) => {
      const index = await actual.verifyRecoveryCode(code, hashedCodes)
      await recoveryCheck.afterVerify?.()
      return index
    },
  }
})

// Lets a test hold every password check until all the concurrent sign-ins have
// reached theirs, so that none of them has accepted a code before the others start.
const passwordCheck = vi.hoisted(() => ({
  afterVerify: null as (() => Promise<void>) | null,
}))

vi.mock('@/lib/password', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/password')>()
  return {
    ...actual,
    verifyPassword: async (password: string, hash: string) => {
      const valid = await actual.verifyPassword(password, hash)
      await passwordCheck.afterVerify?.()
      return valid
    },
  }
})

import { POST as preCheck } from '@/app/api/auth/2fa/verify/route'
import { POST as passwordPreCheck } from '@/app/api/auth/check-2fa/route'
import '@/lib/auth'
import { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import { RATE_LIMITS, type RateLimitEndpoint } from '@/lib/rate-limit'
import { countRemainingRecoveryCodes, encryptTotpSecret, generateTotpSecret } from '@/lib/totp'

const USERNAME = 'punt446-two-factor-user'
const PASSWORD = 'Correct-Horse-446'
const RECOVERY_CODES = [
  'AAAAA-00001',
  'BBBBB-00002',
  'CCCCC-00003',
  'DDDDD-00004',
  'EEEEE-00005',
  'FFFFF-00006',
  'ABCDE-00007',
  'FEDCB-00008',
]
// The app hashes with 12 rounds; 4 keeps these tests fast and verifies the same way.
const BCRYPT_TEST_ROUNDS = 4

// Each test makes a few dozen round trips to a database that other test runs may share.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

let userId: string
let totpSecret: string

const WRONG_PASSWORD = 'Wrong-Password-452'
const WRONG_RECOVERY_CODE = 'ZZZZZ-99999'
/** What authorize() throws, by its `code`, when an attempt is refused by the rate limit. */
const RATE_LIMITED = { code: 'rate_limited' }

/** A request from one "client": the User-Agent is what the fingerprint key hashes. */
function clientHeaders(client: string) {
  return { 'Content-Type': 'application/json', 'User-Agent': client }
}

/** POST /api/auth/callback/credentials, which is what runs authorize(). */
function authorize(credentials: Credentials, client = 'test-client') {
  const provider = nextAuth.config?.providers[0]
  if (!provider) throw new Error('auth.ts did not register a credentials provider')
  const request = new Request('http://localhost:3000/api/auth/callback/credentials', {
    method: 'POST',
    headers: clientHeaders(client),
  })
  return (provider.authorize as Authorize)(credentials, request)
}

/** The jwt callback, which Auth.js runs with authorize()'s result to build the session. */
function jwtCallback(params: { token: Token; user?: AuthorizedUser }) {
  const jwt = nextAuth.config?.callbacks.jwt
  if (!jwt) throw new Error('auth.ts did not register a jwt callback')
  return (jwt as JwtCallback)(params)
}

/** POST /api/auth/check-2fa: the password pre-check the login form makes first. */
function preCheckPassword(password: string, username = USERNAME, client = 'test-client') {
  return passwordPreCheck(
    new Request('http://localhost:3000/api/auth/check-2fa', {
      method: 'POST',
      headers: clientHeaders(client),
      body: JSON.stringify({ username, password }),
    }),
  )
}

/** The credentials sign-in the login form performs after a successful pre-check. */
function signInWithRecoveryCode(code: string) {
  return authorize({
    username: USERNAME,
    password: PASSWORD,
    totpCode: code,
    isRecoveryCode: 'true',
  })
}

function signInWithTotp(code: string) {
  return authorize({ username: USERNAME, password: PASSWORD, totpCode: code })
}

function preCheckCode(code: string, options: { isRecoveryCode: boolean; password?: string }) {
  return preCheck(
    new Request('http://localhost:3000/api/auth/2fa/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: USERNAME,
        password: options.password ?? PASSWORD,
        code,
        isRecoveryCode: options.isRecoveryCode,
      }),
    }),
  )
}

async function remainingRecoveryCodes() {
  const user = await db.user.findUniqueOrThrow({ where: { id: userId } })
  return countRemainingRecoveryCodes(user.totpRecoveryCodes)
}

async function failedTwoFactorAttempts() {
  const record = await db.rateLimit.findUnique({
    where: { identifier_endpoint: { identifier: USERNAME, endpoint: 'auth/2fa' } },
  })
  return record?.count ?? 0
}

async function failedPasswordAttempts() {
  const record = await db.rateLimit.findUnique({
    where: { identifier_endpoint: { identifier: USERNAME, endpoint: 'auth/login' } },
  })
  return record?.count ?? 0
}

/** Every counter of one limit, whoever it belongs to. */
async function counters(endpoint: RateLimitEndpoint) {
  const rows = await db.rateLimit.findMany({ where: { endpoint } })
  return rows.map((row) => ({ identifier: row.identifier, count: row.count }))
}

/** Releases the held password checks only once `count` sign-ins have all made theirs. */
function holdPasswordChecksUntil(count: number) {
  let arrived = 0
  let release: () => void = () => {}
  const allArrived = new Promise<void>((resolve) => {
    release = resolve
  })
  passwordCheck.afterVerify = () => {
    arrived += 1
    if (arrived >= count) release()
    return allArrived
  }
}

/** The 30-second TOTP window the (frozen) clock is in, and codes for the windows around it. */
function currentWindowStart() {
  return Math.floor(Date.now() / 30_000) * 30_000
}

function codeForWindowStarting(windowStart: number) {
  return generateSync({ secret: totpSecret, epoch: windowStart / 1000 })
}

function wrongCodeFor(...validCodes: string[]) {
  return ['000000', '000001', '000002', '000003'].find((code) => !validCodes.includes(code)) ?? ''
}

/** Releases the held recovery-code checks only once `count` sign-ins have all made theirs. */
function holdRecoveryChecksUntil(count: number) {
  let arrived = 0
  let release: () => void = () => {}
  const allArrived = new Promise<void>((resolve) => {
    release = resolve
  })
  recoveryCheck.afterVerify = () => {
    arrived += 1
    if (arrived >= count) release()
    return allArrived
  }
}

async function cleanup() {
  // This file owns the test database while it runs (database tests run one file at a time).
  await db.rateLimit.deleteMany()
  await db.user.deleteMany({ where: { username: USERNAME } })
}

beforeEach(async () => {
  vi.stubEnv('AUTH_SECRET', 'test-auth-secret-value')
  await cleanup()

  totpSecret = generateTotpSecret()
  const user = await db.user.create({
    data: {
      username: USERNAME,
      name: 'Two Factor User',
      passwordHash: await bcrypt.hash(PASSWORD, BCRYPT_TEST_ROUNDS),
      totpEnabled: true,
      totpSecret: encryptTotpSecret(totpSecret),
      totpRecoveryCodes: await Promise.all(
        RECOVERY_CODES.map((code) => bcrypt.hash(code, BCRYPT_TEST_ROUNDS)),
      ),
    },
  })
  userId = user.id
})

afterEach(async () => {
  recoveryCheck.afterVerify = null
  passwordCheck.afterVerify = null
  vi.useRealTimers()
  await cleanup()
  vi.unstubAllEnvs()
})

describe('signing in with a recovery code', () => {
  it('signs in when the form pre-checks the code and then signs in with it', async () => {
    const code = RECOVERY_CODES[2]

    const preCheckResponse = await preCheckCode(code, { isRecoveryCode: true })
    expect(preCheckResponse.status).toBe(200)
    expect(await preCheckResponse.json()).toMatchObject({ verified: true })

    await expect(signInWithRecoveryCode(code)).resolves.toMatchObject({ id: userId })
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length - 1)
  })

  it('accepts the code in lower case with surrounding spaces, as typed', async () => {
    const typed = `  ${RECOVERY_CODES[0].toLowerCase()} `

    expect((await preCheckCode(typed, { isRecoveryCode: true })).status).toBe(200)
    await expect(signInWithRecoveryCode(typed)).resolves.toMatchObject({ id: userId })
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length - 1)
  })

  it('does not change the account when a code is only pre-checked', async () => {
    const before = await db.user.findUniqueOrThrow({ where: { id: userId } })

    const first = await preCheckCode(RECOVERY_CODES[0], { isRecoveryCode: true })
    const second = await preCheckCode(RECOVERY_CODES[0], { isRecoveryCode: true })

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    const after = await db.user.findUniqueOrThrow({ where: { id: userId } })
    expect(after).toEqual(before)
  })

  it('rejects a code that has already been used to sign in', async () => {
    const code = RECOVERY_CODES[5]
    await preCheckCode(code, { isRecoveryCode: true })
    await signInWithRecoveryCode(code)

    const preCheckResponse = await preCheckCode(code, { isRecoveryCode: true })
    expect(preCheckResponse.status).toBe(401)
    expect(await preCheckResponse.json()).toEqual({ error: 'Invalid recovery code' })

    await expect(signInWithRecoveryCode(code)).rejects.toThrow('INVALID_2FA_CODE')
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length - 1)
  })

  it('uses one code per sign-in and leaves the others valid', async () => {
    await signInWithRecoveryCode(RECOVERY_CODES[0])
    await signInWithRecoveryCode(RECOVERY_CODES[7])

    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length - 2)
    await expect(signInWithRecoveryCode(RECOVERY_CODES[0])).rejects.toThrow('INVALID_2FA_CODE')
    await expect(signInWithRecoveryCode(RECOVERY_CODES[3])).resolves.toMatchObject({ id: userId })
  })

  it('signs in when the codes are stored in the legacy JSON-string form', async () => {
    const user = await db.user.findUniqueOrThrow({ where: { id: userId } })
    await db.user.update({
      where: { id: userId },
      data: { totpRecoveryCodes: JSON.stringify(user.totpRecoveryCodes) },
    })
    const code = RECOVERY_CODES[6]

    expect((await preCheckCode(code, { isRecoveryCode: true })).status).toBe(200)
    await expect(signInWithRecoveryCode(code)).resolves.toMatchObject({ id: userId })
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length - 1)
    await expect(signInWithRecoveryCode(code)).rejects.toThrow('INVALID_2FA_CODE')
  })

  it('lets only one of several concurrent sign-ins use the same code', async () => {
    const attempts = 4
    holdRecoveryChecksUntil(attempts)

    const results = await Promise.allSettled(
      Array.from({ length: attempts }, () => signInWithRecoveryCode(RECOVERY_CODES[1])),
    )

    const signedIn = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    expect(signedIn).toHaveLength(1)
    expect(rejected).toHaveLength(attempts - 1)
    for (const result of rejected) {
      expect((result.reason as Error).message).toBe('INVALID_2FA_CODE')
    }
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length - 1)
  })

  it('never brings a used code back when two codes are used at the same time', async () => {
    const codes = [RECOVERY_CODES[3], RECOVERY_CODES[4]]
    holdRecoveryChecksUntil(codes.length)

    const results = await Promise.allSettled(codes.map((code) => signInWithRecoveryCode(code)))
    recoveryCheck.afterVerify = null

    // Every sign-in that succeeded cost exactly one code...
    const signedIn = results.filter((r) => r.status === 'fulfilled')
    expect(signedIn.length).toBeGreaterThanOrEqual(1)
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length - signedIn.length)

    // ...and that code is gone for good.
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') {
        await expect(signInWithRecoveryCode(codes[index])).rejects.toThrow('INVALID_2FA_CODE')
      }
    }
  })
})

describe('the recovery code pre-check as a guessing oracle', () => {
  it('counts a wrong recovery code toward the rate limit', async () => {
    const response = await preCheckCode('ZZZZZ-99999', { isRecoveryCode: true })

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Invalid recovery code' })
    expect(await failedTwoFactorAttempts()).toBe(1)
  })

  it('does not say whether a code is valid when the password is wrong', async () => {
    const response = await preCheckCode(RECOVERY_CODES[0], {
      isRecoveryCode: true,
      password: 'Wrong-Password-446',
    })

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Invalid credentials' })
    // A wrong password is a failed password attempt (PUNT-460), wherever it is sent
    expect(await failedPasswordAttempts()).toBe(1)
    expect(await failedTwoFactorAttempts()).toBe(0)
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length)
  })

  it('stops answering once the failed attempts reach the limit, even for a valid code', async () => {
    const limit = RATE_LIMITS['auth/2fa'].limit
    for (let attempt = 0; attempt < limit; attempt++) {
      const response = await preCheckCode('ZZZZZ-99999', { isRecoveryCode: true })
      expect(response.status).toBe(401)
    }

    const response = await preCheckCode(RECOVERY_CODES[0], { isRecoveryCode: true })

    expect(response.status).toBe(429)
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length)
  })

  it('does not count a successful pre-check, and a sign-in clears earlier failures', async () => {
    await preCheckCode('ZZZZZ-99999', { isRecoveryCode: true })
    await preCheckCode(RECOVERY_CODES[0], { isRecoveryCode: true })
    expect(await failedTwoFactorAttempts()).toBe(1)

    await signInWithRecoveryCode(RECOVERY_CODES[0])

    expect(await failedTwoFactorAttempts()).toBe(0)
  })
})

describe('signing in with an authenticator code', () => {
  beforeEach(() => {
    // Freeze the clock ten seconds into a 30-second TOTP window so that no test
    // straddles a window boundary. Only Date is faked; timers still run.
    const windowStart = Math.floor(Date.now() / 30_000) * 30_000
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(windowStart + 10_000)
  })

  it('signs in when the form pre-checks the code and then signs in with it', async () => {
    const code = generateSync({ secret: totpSecret })

    const preCheckResponse = await preCheckCode(code, { isRecoveryCode: false })
    expect(preCheckResponse.status).toBe(200)
    expect(await preCheckResponse.json()).toEqual({ verified: true })

    await expect(signInWithTotp(code)).resolves.toMatchObject({ id: userId })
    const user = await db.user.findUniqueOrThrow({ where: { id: userId } })
    // The replay marker is the window the accepted code belongs to, not the time of day
    expect(user.totpLastUsedAt).toEqual(new Date(currentWindowStart()))
    expect(countRemainingRecoveryCodes(user.totpRecoveryCodes)).toBe(RECOVERY_CODES.length)
  })

  it('rejects the same code a second time in the same window', async () => {
    const code = generateSync({ secret: totpSecret })
    await preCheckCode(code, { isRecoveryCode: false })
    await signInWithTotp(code)

    const preCheckResponse = await preCheckCode(code, { isRecoveryCode: false })
    expect(preCheckResponse.status).toBe(401)
    expect((await preCheckResponse.json()).error).toMatch(/already used/)

    await expect(signInWithTotp(code)).rejects.toThrow('2FA_CODE_ALREADY_USED')
  })

  it('rejects a wrong code and counts it toward the rate limit', async () => {
    const code = generateSync({ secret: totpSecret })
    const wrongCode = code === '000000' ? '000001' : '000000'

    const preCheckResponse = await preCheckCode(wrongCode, { isRecoveryCode: false })
    expect(preCheckResponse.status).toBe(401)
    expect(await preCheckResponse.json()).toEqual({ error: 'Invalid verification code' })
    expect(await failedTwoFactorAttempts()).toBe(1)

    await expect(signInWithTotp(wrongCode)).rejects.toThrow('INVALID_2FA_CODE')
  })

  describe('one code, one sign-in (RFC 6238 section 5.2)', () => {
    let windowStart: number

    beforeEach(() => {
      windowStart = currentWindowStart()
    })

    it('rejects a code used at second 29 of its window when it is replayed at second 31', async () => {
      vi.setSystemTime(windowStart + 29_000)
      const code = generateSync({ secret: totpSecret })
      await expect(signInWithTotp(code)).resolves.toMatchObject({ id: userId })

      // Two seconds later the clock is in the next window, where the verifier
      // still accepts the previous window's code to allow for clock drift.
      vi.setSystemTime(windowStart + 31_000)

      const preCheckResponse = await preCheckCode(code, { isRecoveryCode: false })
      expect(preCheckResponse.status).toBe(401)
      expect((await preCheckResponse.json()).error).toMatch(/already used/)
      await expect(signInWithTotp(code)).rejects.toThrow('2FA_CODE_ALREADY_USED')
    })

    it('accepts the next code as soon as its window starts', async () => {
      vi.setSystemTime(windowStart + 29_000)
      await signInWithTotp(generateSync({ secret: totpSecret }))

      vi.setSystemTime(windowStart + 31_000)
      const nextCode = generateSync({ secret: totpSecret })

      expect((await preCheckCode(nextCode, { isRecoveryCode: false })).status).toBe(200)
      await expect(signInWithTotp(nextCode)).resolves.toMatchObject({ id: userId })
    })

    it('still accepts an unused code from the previous window, once', async () => {
      const previousCode = codeForWindowStarting(windowStart - 30_000)

      await expect(signInWithTotp(previousCode)).resolves.toMatchObject({ id: userId })
      const user = await db.user.findUniqueOrThrow({ where: { id: userId } })
      expect(user.totpLastUsedAt).toEqual(new Date(windowStart - 30_000))

      await expect(signInWithTotp(previousCode)).rejects.toThrow('2FA_CODE_ALREADY_USED')
    })

    it('rejects an older code once a newer one has been accepted', async () => {
      const previousCode = codeForWindowStarting(windowStart - 30_000)
      await signInWithTotp(generateSync({ secret: totpSecret }))

      const preCheckResponse = await preCheckCode(previousCode, { isRecoveryCode: false })
      expect(preCheckResponse.status).toBe(401)
      expect((await preCheckResponse.json()).error).toMatch(/already used/)
      await expect(signInWithTotp(previousCode)).rejects.toThrow('2FA_CODE_ALREADY_USED')
    })

    it('rejects the same code for the rest of its window and the one after it', async () => {
      const code = generateSync({ secret: totpSecret })
      await signInWithTotp(code)

      for (const seconds of [11, 29, 30, 45, 59]) {
        vi.setSystemTime(windowStart + seconds * 1000)
        await expect(signInWithTotp(code), `at second ${seconds}`).rejects.toThrow(
          '2FA_CODE_ALREADY_USED',
        )
      }
    })

    it('lets only one of several concurrent sign-ins use the same code', async () => {
      const attempts = 4
      const code = generateSync({ secret: totpSecret })
      holdPasswordChecksUntil(attempts)

      const results = await Promise.allSettled(
        Array.from({ length: attempts }, () => signInWithTotp(code)),
      )

      const signedIn = results.filter((r) => r.status === 'fulfilled')
      const rejected = results.filter((r) => r.status === 'rejected')
      expect(signedIn).toHaveLength(1)
      expect(rejected).toHaveLength(attempts - 1)
      for (const result of rejected) {
        expect((result.reason as Error).message).toBe('2FA_CODE_ALREADY_USED')
      }
    })

    it('does not count a replayed code toward the rate limit', async () => {
      const code = generateSync({ secret: totpSecret })
      await signInWithTotp(code)

      await expect(signInWithTotp(code)).rejects.toThrow('2FA_CODE_ALREADY_USED')
      await preCheckCode(code, { isRecoveryCode: false })

      expect(await failedTwoFactorAttempts()).toBe(0)
    })
  })

  describe('after a recovery-code sign-in', () => {
    it('accepts an authenticator code in the same window', async () => {
      await expect(signInWithRecoveryCode(RECOVERY_CODES[0])).resolves.toMatchObject({ id: userId })
      const afterRecovery = await db.user.findUniqueOrThrow({ where: { id: userId } })
      expect(afterRecovery.totpLastUsedAt).toBeNull()

      const code = generateSync({ secret: totpSecret })
      expect((await preCheckCode(code, { isRecoveryCode: false })).status).toBe(200)
      await expect(signInWithTotp(code)).resolves.toMatchObject({ id: userId })
    })

    it('still rejects an authenticator code that was already used', async () => {
      const code = generateSync({ secret: totpSecret })
      await signInWithTotp(code)
      await signInWithRecoveryCode(RECOVERY_CODES[0])

      await expect(signInWithTotp(code)).rejects.toThrow('2FA_CODE_ALREADY_USED')
    })
  })

  describe('a code that is not six digits', () => {
    const malformedCodes = ['12345', '1234567', 'abcdef', '12 456', ' 123456']

    it.each(malformedCodes)(
      'is an invalid code, and counted, at the pre-check: "%s"',
      async (code) => {
        const response = await preCheckCode(code, { isRecoveryCode: false })

        expect(response.status).toBe(401)
        expect(await response.json()).toEqual({ error: 'Invalid verification code' })
        expect(await failedTwoFactorAttempts()).toBe(1)
      },
    )

    it.each(malformedCodes)('is an invalid code, and counted, at sign-in: "%s"', async (code) => {
      await expect(signInWithTotp(code)).rejects.toThrow('INVALID_2FA_CODE')

      expect(await failedTwoFactorAttempts()).toBe(1)
      const user = await db.user.findUniqueOrThrow({ where: { id: userId } })
      expect(user.totpLastUsedAt).toBeNull()
    })
  })
})

describe('guessing passwords at the sign-in callback, without the pre-check', () => {
  const loginLimit = RATE_LIMITS['auth/login'].limit

  /** A sign-in that would succeed: correct password and an unused recovery code. */
  function validSignIn() {
    return signInWithRecoveryCode(RECOVERY_CODES[0])
  }

  it('counts each wrong password', async () => {
    await expect(authorize({ username: USERNAME, password: WRONG_PASSWORD })).resolves.toBeNull()
    await expect(authorize({ username: USERNAME, password: WRONG_PASSWORD })).resolves.toBeNull()

    expect(await failedPasswordAttempts()).toBe(2)
    expect(await failedTwoFactorAttempts()).toBe(0)
  })

  it('refuses the correct password once the limit of wrong ones is reached', async () => {
    for (let attempt = 0; attempt < loginLimit; attempt++) {
      await expect(authorize({ username: USERNAME, password: WRONG_PASSWORD })).resolves.toBeNull()
    }

    await expect(authorize({ username: USERNAME, password: WRONG_PASSWORD })).rejects.toMatchObject(
      RATE_LIMITED,
    )
    await expect(validSignIn()).rejects.toMatchObject(RATE_LIMITED)
    expect(await failedPasswordAttempts()).toBe(loginLimit)
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length)
  })

  it('shares the limit with the pre-check: failures there are refused here', async () => {
    for (let attempt = 0; attempt < loginLimit; attempt++) {
      expect((await preCheckPassword(WRONG_PASSWORD)).status).toBe(401)
    }
    expect((await preCheckPassword(PASSWORD)).status).toBe(429)

    await expect(validSignIn()).rejects.toMatchObject(RATE_LIMITED)
  })

  it('shares the limit with the pre-check: failures here are refused there', async () => {
    for (let attempt = 0; attempt < loginLimit; attempt++) {
      await authorize({ username: USERNAME, password: WRONG_PASSWORD })
    }

    expect((await preCheckPassword(PASSWORD)).status).toBe(429)
  })

  it('adds up failures from the pre-check and the callback', async () => {
    for (let attempt = 0; attempt < loginLimit - 3; attempt++) {
      await preCheckPassword(WRONG_PASSWORD)
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(authorize({ username: USERNAME, password: WRONG_PASSWORD })).resolves.toBeNull()
    }

    await expect(validSignIn()).rejects.toMatchObject(RATE_LIMITED)
  })

  it('lets only as many simultaneous wrong passwords through as the limit allows', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: loginLimit + 6 }, () =>
        authorize({ username: USERNAME, password: WRONG_PASSWORD }),
      ),
    )

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(loginLimit)
    const refused = results.filter((r) => r.status === 'rejected')
    expect(refused).toHaveLength(6)
    for (const result of refused) {
      expect(result.reason).toMatchObject(RATE_LIMITED)
    }
  })

  it('limits unknown usernames per client, with the same error as for a real account', async () => {
    for (let attempt = 0; attempt < loginLimit; attempt++) {
      await expect(
        authorize({ username: `punt452-nobody-${attempt}`, password: WRONG_PASSWORD }, 'client-a'),
      ).resolves.toBeNull()
    }

    await expect(
      authorize({ username: 'punt452-nobody-else', password: WRONG_PASSWORD }, 'client-a'),
    ).rejects.toMatchObject(RATE_LIMITED)
    // The same client is refused at the pre-check too: one counter for both
    expect((await preCheckPassword(WRONG_PASSWORD, 'punt452-nobody', 'client-a')).status).toBe(429)
    // Another client, and a real account, are not affected
    await expect(
      authorize({ username: 'punt452-nobody-else', password: WRONG_PASSWORD }, 'client-b'),
    ).resolves.toBeNull()
    await expect(validSignIn()).resolves.toMatchObject({ id: userId })
  })

  it('does not count a sign-in with the correct password, and clears earlier failures', async () => {
    await db.user.update({ where: { id: userId }, data: { totpEnabled: false } })
    for (let round = 0; round < loginLimit + 2; round++) {
      await expect(authorize({ username: USERNAME, password: PASSWORD })).resolves.toMatchObject({
        id: userId,
      })
    }
    expect(await counters('auth/login')).toEqual([])

    await authorize({ username: USERNAME, password: WRONG_PASSWORD })
    await authorize({ username: USERNAME, password: WRONG_PASSWORD })
    expect(await failedPasswordAttempts()).toBe(2)

    await authorize({ username: USERNAME, password: PASSWORD })
    expect(await counters('auth/login')).toEqual([])
  })

  it('does not count the correct password when the code is still to come', async () => {
    await authorize({ username: USERNAME, password: WRONG_PASSWORD })

    await expect(authorize({ username: USERNAME, password: PASSWORD })).rejects.toThrow(
      '2FA_REQUIRED',
    )

    expect(await failedPasswordAttempts()).toBe(1)
    expect(await failedTwoFactorAttempts()).toBe(0)
  })
})

describe('guessing codes at the sign-in callback, without the pre-check', () => {
  const codeLimit = RATE_LIMITS['auth/2fa'].limit

  it('counts a wrong code as a failed code attempt, not a failed password attempt', async () => {
    await expect(signInWithRecoveryCode(WRONG_RECOVERY_CODE)).rejects.toThrow('INVALID_2FA_CODE')
    await expect(
      signInWithTotp(wrongCodeFor(generateSync({ secret: totpSecret }))),
    ).rejects.toThrow('INVALID_2FA_CODE')

    expect(await failedTwoFactorAttempts()).toBe(2)
    expect(await failedPasswordAttempts()).toBe(0)
  })

  it('refuses a valid recovery code once the limit of wrong ones is reached', async () => {
    for (let attempt = 0; attempt < codeLimit; attempt++) {
      await expect(signInWithRecoveryCode(WRONG_RECOVERY_CODE)).rejects.toThrow('INVALID_2FA_CODE')
    }

    await expect(signInWithRecoveryCode(RECOVERY_CODES[0])).rejects.toMatchObject(RATE_LIMITED)
    expect(await failedTwoFactorAttempts()).toBe(codeLimit)
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length)
  })

  it('refuses a valid authenticator code once the limit of wrong ones is reached', async () => {
    const code = generateSync({ secret: totpSecret })
    for (let attempt = 0; attempt < codeLimit; attempt++) {
      await expect(signInWithTotp(wrongCodeFor(code))).rejects.toThrow('INVALID_2FA_CODE')
    }

    await expect(signInWithTotp(code)).rejects.toMatchObject(RATE_LIMITED)
    const user = await db.user.findUniqueOrThrow({ where: { id: userId } })
    expect(user.totpLastUsedAt).toBeNull()
    expect(user.lastLoginAt).toBeNull()
  })

  it('shares the limit with the pre-check, in both directions', async () => {
    for (let attempt = 0; attempt < codeLimit - 2; attempt++) {
      expect((await preCheckCode(WRONG_RECOVERY_CODE, { isRecoveryCode: true })).status).toBe(401)
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(signInWithRecoveryCode(WRONG_RECOVERY_CODE)).rejects.toThrow('INVALID_2FA_CODE')
    }

    expect((await preCheckCode(RECOVERY_CODES[0], { isRecoveryCode: true })).status).toBe(429)
    await expect(signInWithRecoveryCode(RECOVERY_CODES[0])).rejects.toMatchObject(RATE_LIMITED)
  })

  it('lets only as many simultaneous wrong codes through as the limit allows', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: codeLimit + 5 }, () => signInWithRecoveryCode(WRONG_RECOVERY_CODE)),
    )

    const messages = results.map((r) => (r.status === 'rejected' ? r.reason : null))
    expect(messages.filter((e) => e?.message === 'INVALID_2FA_CODE')).toHaveLength(codeLimit)
    expect(messages.filter((e) => e?.code === RATE_LIMITED.code)).toHaveLength(5)
  })

  it('does not count a recovery-code attempt for an account that has no recovery codes', async () => {
    await db.user.update({ where: { id: userId }, data: { totpRecoveryCodes: Prisma.DbNull } })

    await expect(signInWithRecoveryCode(RECOVERY_CODES[0])).resolves.toBeNull()

    expect(await failedTwoFactorAttempts()).toBe(0)
  })
})

describe('guessing passwords at the code pre-check (PUNT-460)', () => {
  // POST /api/auth/2fa/verify checks the password before it looks at the code.
  // A wrong password there is one more password guess, so it belongs to the
  // same limit as the password pre-check and the sign-in callback.
  const loginLimit = RATE_LIMITS['auth/login'].limit
  const codeLimit = RATE_LIMITS['auth/2fa'].limit
  const guessPasswordAtCodePreCheck = (code = '000000') =>
    preCheckCode(code, { isRecoveryCode: false, password: WRONG_PASSWORD })

  it('counts a wrong password as a failed password attempt, not a failed code attempt', async () => {
    const response = await guessPasswordAtCodePreCheck()

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Invalid credentials' })
    expect(await counters('auth/login')).toEqual([{ identifier: USERNAME, count: 1 }])
    expect(await counters('auth/2fa')).toEqual([])
  })

  it('allows as many wrong passwords as the login limit, not five more on top of it', async () => {
    const statuses: number[] = []
    for (let attempt = 0; attempt < loginLimit + 2; attempt++) {
      statuses.push((await guessPasswordAtCodePreCheck()).status)
    }

    expect(statuses).toEqual([...Array(loginLimit).fill(401), 429, 429])
    expect(await counters('auth/login')).toEqual([{ identifier: USERNAME, count: loginLimit }])
    expect(await counters('auth/2fa')).toEqual([])
    // The limit is the one the other two password checks use: they are closed too
    expect((await preCheckPassword(PASSWORD)).status).toBe(429)
    await expect(authorize({ username: USERNAME, password: PASSWORD })).rejects.toMatchObject(
      RATE_LIMITED,
    )
  })

  it('adds up wrong passwords from all three places that check one', async () => {
    const perPlace = Math.floor(loginLimit / 3)
    for (let attempt = 0; attempt < perPlace; attempt++) {
      expect((await preCheckPassword(WRONG_PASSWORD)).status).toBe(401)
      expect((await guessPasswordAtCodePreCheck()).status).toBe(401)
      await expect(authorize({ username: USERNAME, password: WRONG_PASSWORD })).resolves.toBeNull()
    }
    expect(await failedPasswordAttempts()).toBe(perPlace * 3)

    for (let attempt = perPlace * 3; attempt < loginLimit; attempt++) {
      expect((await guessPasswordAtCodePreCheck()).status).toBe(401)
    }

    expect((await guessPasswordAtCodePreCheck()).status).toBe(429)
    expect((await preCheckCode(RECOVERY_CODES[0], { isRecoveryCode: true })).status).toBe(429)
    expect(await failedTwoFactorAttempts()).toBe(0)
  })

  it('refuses a password guess here once the other password checks have used up the limit', async () => {
    for (let attempt = 0; attempt < loginLimit; attempt++) {
      await preCheckPassword(WRONG_PASSWORD)
    }

    expect((await guessPasswordAtCodePreCheck()).status).toBe(429)
  })

  it('counts a wrong code with the correct password as a failed code attempt only', async () => {
    const response = await preCheckCode(WRONG_RECOVERY_CODE, { isRecoveryCode: true })

    expect(response.status).toBe(401)
    expect(await failedTwoFactorAttempts()).toBe(1)
    // The slot the password check took was given back
    expect(await failedPasswordAttempts()).toBe(0)
  })

  it('keeps the two limits apart: used-up code attempts do not use up password attempts', async () => {
    for (let attempt = 0; attempt < codeLimit; attempt++) {
      expect((await preCheckCode(WRONG_RECOVERY_CODE, { isRecoveryCode: true })).status).toBe(401)
    }

    // No more codes are looked at, with the right password...
    expect((await preCheckCode(RECOVERY_CODES[0], { isRecoveryCode: true })).status).toBe(429)
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length)
    // ...while a wrong password is still answered, and counted, as a wrong password
    expect((await guessPasswordAtCodePreCheck()).status).toBe(401)
    expect(await failedPasswordAttempts()).toBe(1)
    expect(await failedTwoFactorAttempts()).toBe(codeLimit)
  })

  it('counts an unknown username per client, on the login limit', async () => {
    const guess = (username: string) =>
      preCheck(
        new Request('http://localhost:3000/api/auth/2fa/verify', {
          method: 'POST',
          headers: clientHeaders('one-client'),
          body: JSON.stringify({ username, password: WRONG_PASSWORD, code: '000000' }),
        }),
      )

    const statuses: number[] = []
    for (let attempt = 0; attempt < loginLimit + 1; attempt++) {
      statuses.push((await guess(`punt460-nobody-${attempt}`)).status)
    }

    expect(statuses).toEqual([...Array(loginLimit).fill(401), 429])
    expect(await counters('auth/login')).toEqual([
      { identifier: expect.stringMatching(/^fingerprint:/), count: loginLimit },
    ])
    expect(await counters('auth/2fa')).toEqual([])
  })
})

describe("the login form's own sequence: pre-check, then sign-in", () => {
  it('leaves no counter behind for a correct password and code', async () => {
    const code = RECOVERY_CODES[0]

    expect((await preCheckPassword(PASSWORD)).status).toBe(200)
    expect((await preCheckCode(code, { isRecoveryCode: true })).status).toBe(200)
    expect(await failedPasswordAttempts()).toBe(0)
    expect(await failedTwoFactorAttempts()).toBe(0)

    await expect(signInWithRecoveryCode(code)).resolves.toMatchObject({ id: userId })
    expect(await counters('auth/login')).toEqual([])
    expect(await counters('auth/2fa')).toEqual([])
  })

  it('never locks out a user who keeps signing in correctly', async () => {
    for (const code of RECOVERY_CODES) {
      expect((await preCheckPassword(PASSWORD)).status).toBe(200)
      expect((await preCheckCode(code, { isRecoveryCode: true })).status).toBe(200)
      await expect(signInWithRecoveryCode(code)).resolves.toMatchObject({ id: userId })
    }
  })

  it('counts a wrong password once, and a wrong code once, then clears both on success', async () => {
    // The form stops at a failed pre-check: it never sends that attempt to sign-in
    expect((await preCheckPassword(WRONG_PASSWORD)).status).toBe(401)
    expect((await preCheckPassword(PASSWORD)).status).toBe(200)
    expect((await preCheckCode(WRONG_RECOVERY_CODE, { isRecoveryCode: true })).status).toBe(401)
    expect((await preCheckCode(RECOVERY_CODES[0], { isRecoveryCode: true })).status).toBe(200)
    expect(await failedPasswordAttempts()).toBe(1)
    expect(await failedTwoFactorAttempts()).toBe(1)

    await expect(signInWithRecoveryCode(RECOVERY_CODES[0])).resolves.toMatchObject({ id: userId })

    expect(await counters('auth/login')).toEqual([])
    expect(await counters('auth/2fa')).toEqual([])
  })

  it('signs in on the last attempt the limits allow', async () => {
    for (let attempt = 0; attempt < RATE_LIMITS['auth/login'].limit - 1; attempt++) {
      await preCheckPassword(WRONG_PASSWORD)
    }
    for (let attempt = 0; attempt < RATE_LIMITS['auth/2fa'].limit - 1; attempt++) {
      await preCheckCode(WRONG_RECOVERY_CODE, { isRecoveryCode: true })
    }

    expect((await preCheckPassword(PASSWORD)).status).toBe(200)
    expect((await preCheckCode(RECOVERY_CODES[0], { isRecoveryCode: true })).status).toBe(200)
    await expect(signInWithRecoveryCode(RECOVERY_CODES[0])).resolves.toMatchObject({ id: userId })
  })
})

describe('a password change that lands while a sign-in is in progress', () => {
  /** What PATCH /api/me/password writes. */
  async function changePassword() {
    await db.user.update({
      where: { id: userId },
      data: {
        passwordHash: await bcrypt.hash('Brand-New-Password-452', BCRYPT_TEST_ROUNDS),
        passwordChangedAt: new Date(),
      },
    })
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })

  it('does not leave a session that was authenticated with the old password', async () => {
    // authorize() accepts the old password...
    const user = await signInWithRecoveryCode(RECOVERY_CODES[0])
    if (!user) throw new Error('sign-in failed')

    // ...the password change commits...
    vi.setSystemTime(Date.now() + 5)
    await changePassword()

    // ...and only then does Auth.js build the session, stamping it "signed in now".
    vi.setSystemTime(Date.now() + 5)
    const token = await jwtCallback({ token: { sub: user.id }, user })

    expect(token).toMatchObject({ invalidated: true })
    expect(token.id).toBeUndefined()
    // and it stays rejected on the requests that follow
    vi.setSystemTime(Date.now() + 60_000)
    expect(await jwtCallback({ token })).toMatchObject({ invalidated: true })
  })

  it('keeps a session whose sign-in was not overtaken, until the password changes', async () => {
    const user = await signInWithRecoveryCode(RECOVERY_CODES[0])
    if (!user) throw new Error('sign-in failed')
    vi.setSystemTime(Date.now() + 5)
    const token = await jwtCallback({ token: { sub: user.id }, user })
    expect(token).toMatchObject({ id: userId, username: USERNAME })

    vi.setSystemTime(Date.now() + 60_000)
    expect(await jwtCallback({ token: { ...token } })).toMatchObject({ id: userId })

    await changePassword()
    vi.setSystemTime(Date.now() + 1000)
    expect(await jwtCallback({ token: { ...token } })).toMatchObject({ invalidated: true })
  })

  it('keeps a session that signed in after an earlier password change', async () => {
    await db.user.update({
      where: { id: userId },
      data: { passwordChangedAt: new Date(Date.now() - 3_600_000) },
    })

    const user = await signInWithRecoveryCode(RECOVERY_CODES[0])
    if (!user) throw new Error('sign-in failed')
    const token = await jwtCallback({ token: { sub: user.id }, user })

    expect(token).toMatchObject({ id: userId })
    vi.setSystemTime(Date.now() + 60_000)
    expect(await jwtCallback({ token: { ...token } })).toMatchObject({ id: userId })
  })
})
