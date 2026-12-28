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
type Authorize = (credentials: Credentials, request: Request) => Promise<{ id: string } | null>

// next-auth is replaced by a stub that hands back the config it was given, so
// the real authorize() can be called without a running server.
const nextAuth = vi.hoisted(() => ({
  config: null as { providers: Array<{ authorize: unknown }> } | null,
}))

vi.mock('next-auth', () => ({
  default: (config: { providers: Array<{ authorize: unknown }> }) => {
    nextAuth.config = config
    return { handlers: {}, auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }
  },
}))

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

import { POST as preCheck } from '@/app/api/auth/2fa/verify/route'
import '@/lib/auth'
import { db } from '@/lib/db'
import { RATE_LIMITS } from '@/lib/rate-limit'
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

function authorize(credentials: Credentials) {
  const provider = nextAuth.config?.providers[0]
  if (!provider) throw new Error('auth.ts did not register a credentials provider')
  const request = new Request('http://localhost:3000/api/auth/callback/credentials', {
    method: 'POST',
  })
  return (provider.authorize as Authorize)(credentials, request)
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
  await db.rateLimit.deleteMany({ where: { identifier: USERNAME } })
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
    expect(await failedTwoFactorAttempts()).toBe(1)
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
    expect(user.totpLastUsedAt).toEqual(new Date())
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
})
