/**
 * Integration tests for verifyAndConsumeSecondFactor() and checkSecondFactor()
 * (real test database): the one place that accepts an authenticator code or a
 * recovery code, for sign-in and for every re-authenticated action.
 */

import bcrypt from 'bcryptjs'
import { generateSync } from 'otplib'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Lets a test hold every request right after it has read the user's row, until
// all the concurrent requests have read theirs: each then decides against the
// same snapshot, and only the conditional write can tell them apart.
const userRead = vi.hoisted(() => ({
  afterRead: null as (() => Promise<void>) | null,
}))

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>()
  const db = actual.db.$extends({
    query: {
      user: {
        async findUnique({ args, query }) {
          const row = await query(args)
          await userRead.afterRead?.()
          return row
        },
      },
    },
  })
  return { ...actual, db }
})

import { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import {
  checkSecondFactor,
  type SecondFactorKind,
  verifyAndConsumeSecondFactor,
} from '@/lib/second-factor'
import { countRemainingRecoveryCodes, encryptTotpSecret, generateTotpSecret } from '@/lib/totp'

const USER_ID = 'punt452-second-factor-user'
const RECOVERY_CODES = ['AAAAA-00001', 'BBBBB-00002', 'CCCCC-00003', 'DDDDD-00004']
// The app hashes with 12 rounds; 4 keeps these tests fast and verifies the same way.
const BCRYPT_TEST_ROUNDS = 4
const STEP_MS = 30_000

// Each test makes a few dozen round trips to a database that other test runs may share.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

let totpSecret: string
let windowStart: number

function codeForWindowStarting(start: number) {
  return generateSync({ secret: totpSecret, epoch: start / 1000 })
}

function currentCode() {
  return codeForWindowStarting(windowStart)
}

function wrongCodeFor(...validCodes: string[]) {
  return ['000000', '000001', '000002', '000003'].find((code) => !validCodes.includes(code)) ?? ''
}

async function storedUser() {
  return db.user.findUniqueOrThrow({ where: { id: USER_ID } })
}

async function remainingRecoveryCodes() {
  return countRemainingRecoveryCodes((await storedUser()).totpRecoveryCodes)
}

/** Releases the held requests only once `count` of them have all read the user's row. */
function holdUntilAllHaveRead(count: number) {
  let arrived = 0
  let release: () => void = () => {}
  const allArrived = new Promise<void>((resolve) => {
    release = resolve
  })
  userRead.afterRead = () => {
    arrived += 1
    if (arrived >= count) release()
    return allArrived
  }
}

async function concurrently(count: number, kind: SecondFactorKind, code: string) {
  holdUntilAllHaveRead(count)
  const results = await Promise.all(
    Array.from({ length: count }, () => verifyAndConsumeSecondFactor(USER_ID, code, kind)),
  )
  userRead.afterRead = null
  return results
}

beforeEach(async () => {
  vi.stubEnv('AUTH_SECRET', 'test-auth-secret-value')
  await db.user.deleteMany({ where: { id: USER_ID } })

  // Freeze the clock ten seconds into a 30-second TOTP window so that no test
  // straddles a window boundary. Only Date is faked; timers still run.
  windowStart = Math.floor(Date.now() / STEP_MS) * STEP_MS
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(windowStart + 10_000)

  totpSecret = generateTotpSecret()
  await db.user.create({
    data: {
      id: USER_ID,
      username: USER_ID,
      name: 'Second Factor User',
      totpEnabled: true,
      totpSecret: encryptTotpSecret(totpSecret),
      totpRecoveryCodes: await Promise.all(
        RECOVERY_CODES.map((code) => bcrypt.hash(code, BCRYPT_TEST_ROUNDS)),
      ),
    },
  })
})

afterEach(() => {
  userRead.afterRead = null
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

afterAll(async () => {
  await db.user.deleteMany({ where: { id: USER_ID } })
})

describe('an authenticator code', () => {
  it('is accepted once, and its time step is what is remembered', async () => {
    const code = currentCode()

    expect(await verifyAndConsumeSecondFactor(USER_ID, code, 'totp')).toEqual({
      ok: true,
      method: 'totp',
    })
    expect((await storedUser()).totpLastUsedAt).toEqual(new Date(windowStart))

    expect(await verifyAndConsumeSecondFactor(USER_ID, code, 'totp')).toEqual({
      ok: false,
      reason: 'replayed',
      method: 'totp',
    })
  })

  it('is refused on the other side of a window boundary too', async () => {
    vi.setSystemTime(windowStart + 29_000)
    const code = currentCode()
    await verifyAndConsumeSecondFactor(USER_ID, code, 'totp')

    vi.setSystemTime(windowStart + 31_000)

    expect(await verifyAndConsumeSecondFactor(USER_ID, code, 'totp')).toMatchObject({
      ok: false,
      reason: 'replayed',
    })
    // while the code of the window that has just started is fine
    expect(
      await verifyAndConsumeSecondFactor(
        USER_ID,
        codeForWindowStarting(windowStart + STEP_MS),
        'totp',
      ),
    ).toMatchObject({ ok: true })
    expect((await storedUser()).totpLastUsedAt).toEqual(new Date(windowStart + STEP_MS))
  })

  it('is refused when it is older than the last accepted one, although never used itself', async () => {
    await verifyAndConsumeSecondFactor(USER_ID, currentCode(), 'totp')

    const older = await verifyAndConsumeSecondFactor(
      USER_ID,
      codeForWindowStarting(windowStart - STEP_MS),
      'totp',
    )

    expect(older).toMatchObject({ ok: false, reason: 'replayed' })
    expect((await storedUser()).totpLastUsedAt).toEqual(new Date(windowStart))
  })

  it('from a neighbouring window is accepted, for clock drift, and remembered as that window', async () => {
    const previous = await verifyAndConsumeSecondFactor(
      USER_ID,
      codeForWindowStarting(windowStart - STEP_MS),
      'totp',
    )
    expect(previous).toMatchObject({ ok: true })
    expect((await storedUser()).totpLastUsedAt).toEqual(new Date(windowStart - STEP_MS))

    const next = await verifyAndConsumeSecondFactor(
      USER_ID,
      codeForWindowStarting(windowStart + STEP_MS),
      'totp',
    )
    expect(next).toMatchObject({ ok: true })
    expect((await storedUser()).totpLastUsedAt).toEqual(new Date(windowStart + STEP_MS))

    // The current window's code now lies behind the accepted one
    expect(await verifyAndConsumeSecondFactor(USER_ID, currentCode(), 'totp')).toMatchObject({
      ok: false,
      reason: 'replayed',
    })
  })

  it('that is wrong is invalid and changes nothing', async () => {
    const before = await storedUser()

    const result = await verifyAndConsumeSecondFactor(USER_ID, wrongCodeFor(currentCode()), 'totp')

    expect(result).toEqual({ ok: false, reason: 'invalid', method: 'totp' })
    expect(await storedUser()).toEqual(before)
  })

  it.each(['12345', '1234567', 'abcdef', '12 456', ' 123456', ''])(
    'that is not six digits is malformed, not an error: "%s"',
    async (code) => {
      expect(await verifyAndConsumeSecondFactor(USER_ID, code, 'totp')).toEqual({
        ok: false,
        reason: 'malformed',
        method: 'totp',
      })
    },
  )

  it('is accepted for exactly one of several simultaneous uses', async () => {
    const results = await concurrently(6, 'totp', currentCode())

    expect(results.filter((result) => result.ok)).toHaveLength(1)
    const refused = results.filter((result) => !result.ok)
    expect(refused).toHaveLength(5)
    for (const result of refused) {
      expect(result).toEqual({ ok: false, reason: 'replayed', method: 'totp' })
    }
  })

  it('is not replaced as the marker by an older code accepted at the same moment', async () => {
    holdUntilAllHaveRead(2)
    const [older, newer] = await Promise.all([
      verifyAndConsumeSecondFactor(USER_ID, codeForWindowStarting(windowStart - STEP_MS), 'totp'),
      verifyAndConsumeSecondFactor(USER_ID, currentCode(), 'totp'),
    ])
    userRead.afterRead = null

    // Whichever write came first, the newer code is accepted and its step is the one kept
    expect(newer).toMatchObject({ ok: true })
    expect((await storedUser()).totpLastUsedAt).toEqual(new Date(windowStart))
    // and the older one cannot be used (again) afterwards
    expect(
      await verifyAndConsumeSecondFactor(
        USER_ID,
        codeForWindowStarting(windowStart - STEP_MS),
        'totp',
      ),
    ).toMatchObject({ ok: false, reason: 'replayed' })
    expect([true, false]).toContain(older.ok)
  })

  it('is not taken for a recovery code', async () => {
    const result = await verifyAndConsumeSecondFactor(USER_ID, currentCode(), 'recovery')

    expect(result).toEqual({ ok: false, reason: 'invalid', method: 'recovery' })
    expect((await storedUser()).totpLastUsedAt).toBeNull()
  })
})

describe('a recovery code', () => {
  it('is accepted once, and leaves the authenticator time step alone', async () => {
    expect(await verifyAndConsumeSecondFactor(USER_ID, RECOVERY_CODES[0], 'recovery')).toEqual({
      ok: true,
      method: 'recovery',
    })
    const user = await storedUser()
    expect(countRemainingRecoveryCodes(user.totpRecoveryCodes)).toBe(RECOVERY_CODES.length - 1)
    expect(user.totpLastUsedAt).toBeNull()

    expect(await verifyAndConsumeSecondFactor(USER_ID, RECOVERY_CODES[0], 'recovery')).toEqual({
      ok: false,
      reason: 'invalid',
      method: 'recovery',
    })
    // An authenticator code still works in the same window
    expect(await verifyAndConsumeSecondFactor(USER_ID, currentCode(), 'totp')).toMatchObject({
      ok: true,
    })
  })

  it('is accepted for exactly one of several simultaneous uses', async () => {
    const results = await concurrently(4, 'recovery', RECOVERY_CODES[1])

    expect(results.filter((result) => result.ok)).toHaveLength(1)
    for (const result of results.filter((r) => !r.ok)) {
      expect(result).toEqual({ ok: false, reason: 'invalid', method: 'recovery' })
    }
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length - 1)
  })

  it('never comes back when two different codes are used at the same moment', async () => {
    holdUntilAllHaveRead(2)
    const results = await Promise.all([
      verifyAndConsumeSecondFactor(USER_ID, RECOVERY_CODES[2], 'recovery'),
      verifyAndConsumeSecondFactor(USER_ID, RECOVERY_CODES[3], 'recovery'),
    ])
    userRead.afterRead = null

    const accepted = results.filter((result) => result.ok)
    expect(accepted.length).toBeGreaterThanOrEqual(1)
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length - accepted.length)
    for (const [index, result] of results.entries()) {
      if (result.ok) {
        expect(
          await verifyAndConsumeSecondFactor(USER_ID, RECOVERY_CODES[2 + index], 'recovery'),
        ).toMatchObject({ ok: false, reason: 'invalid' })
      }
    }
  })

  it('that is wrong is invalid and changes nothing', async () => {
    const before = await storedUser()

    expect(await verifyAndConsumeSecondFactor(USER_ID, 'ZZZZZ-99999', 'recovery')).toEqual({
      ok: false,
      reason: 'invalid',
      method: 'recovery',
    })
    expect(await storedUser()).toEqual(before)
  })

  it('is used as given: the caller decides how lenient to be about typing', async () => {
    const typed = ` ${RECOVERY_CODES[0].toLowerCase()} `

    expect(await verifyAndConsumeSecondFactor(USER_ID, typed, 'recovery')).toMatchObject({
      ok: false,
    })
    expect(
      await verifyAndConsumeSecondFactor(USER_ID, typed.toUpperCase().trim(), 'recovery'),
    ).toMatchObject({ ok: true })
  })

  it('cannot be given when the account has none', async () => {
    await db.user.update({ where: { id: USER_ID }, data: { totpRecoveryCodes: Prisma.DbNull } })

    expect(await verifyAndConsumeSecondFactor(USER_ID, RECOVERY_CODES[0], 'recovery')).toEqual({
      ok: false,
      reason: 'no-recovery-codes',
      method: 'recovery',
    })
  })

  it('is not taken for an authenticator code', async () => {
    expect(await verifyAndConsumeSecondFactor(USER_ID, RECOVERY_CODES[0], 'totp')).toEqual({
      ok: false,
      reason: 'malformed',
      method: 'totp',
    })
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length)
  })
})

describe('a code of either kind', () => {
  it('is accepted as an authenticator code when it is one', async () => {
    expect(await verifyAndConsumeSecondFactor(USER_ID, currentCode(), 'either')).toEqual({
      ok: true,
      method: 'totp',
    })
    const user = await storedUser()
    expect(user.totpLastUsedAt).toEqual(new Date(windowStart))
    expect(countRemainingRecoveryCodes(user.totpRecoveryCodes)).toBe(RECOVERY_CODES.length)
  })

  it('is accepted as a recovery code when it is one', async () => {
    expect(await verifyAndConsumeSecondFactor(USER_ID, RECOVERY_CODES[0], 'either')).toEqual({
      ok: true,
      method: 'recovery',
    })
    const user = await storedUser()
    expect(user.totpLastUsedAt).toBeNull()
    expect(countRemainingRecoveryCodes(user.totpRecoveryCodes)).toBe(RECOVERY_CODES.length - 1)
  })

  it('is invalid when it is neither', async () => {
    for (const code of [wrongCodeFor(currentCode()), 'ZZZZZ-99999', '12345']) {
      expect(await verifyAndConsumeSecondFactor(USER_ID, code, 'either'), code).toEqual({
        ok: false,
        reason: 'invalid',
        method: 'totp',
      })
    }
  })

  it('is refused as replayed when it is an authenticator code that was already used', async () => {
    const code = currentCode()
    await verifyAndConsumeSecondFactor(USER_ID, code, 'either')

    expect(await verifyAndConsumeSecondFactor(USER_ID, code, 'either')).toEqual({
      ok: false,
      reason: 'replayed',
      method: 'totp',
    })
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length)
  })

  it('is accepted for exactly one of several simultaneous uses', async () => {
    const withTotp = await concurrently(4, 'either', currentCode())
    const withRecoveryCode = await concurrently(4, 'either', RECOVERY_CODES[0])

    expect(withTotp.filter((result) => result.ok)).toHaveLength(1)
    expect(withRecoveryCode.filter((result) => result.ok)).toHaveLength(1)
  })
})

describe('an account without two-factor authentication', () => {
  it('has no code that could be accepted', async () => {
    await db.user.update({ where: { id: USER_ID }, data: { totpEnabled: false } })

    for (const kind of ['totp', 'recovery', 'either'] as const) {
      const code = kind === 'recovery' ? RECOVERY_CODES[0] : currentCode()
      expect(await verifyAndConsumeSecondFactor(USER_ID, code, kind), kind).toMatchObject({
        ok: false,
        reason: 'not-enabled',
      })
    }
    expect(await verifyAndConsumeSecondFactor('punt452-nobody', currentCode(), 'totp')).toEqual({
      ok: false,
      reason: 'not-enabled',
      method: 'totp',
    })
  })
})

describe('checkSecondFactor (a pre-check: look, do not use)', () => {
  it('gives the same answers without changing the account', async () => {
    const before = await storedUser()
    const code = currentCode()

    expect(await checkSecondFactor(USER_ID, code, 'totp')).toEqual({ ok: true, method: 'totp' })
    expect(await checkSecondFactor(USER_ID, code, 'totp')).toEqual({ ok: true, method: 'totp' })
    expect(await checkSecondFactor(USER_ID, RECOVERY_CODES[0], 'recovery')).toEqual({
      ok: true,
      method: 'recovery',
    })
    expect(await checkSecondFactor(USER_ID, RECOVERY_CODES[0], 'either')).toEqual({
      ok: true,
      method: 'recovery',
    })
    expect(await checkSecondFactor(USER_ID, '12345', 'totp')).toMatchObject({ reason: 'malformed' })
    expect(await checkSecondFactor(USER_ID, 'ZZZZZ-99999', 'recovery')).toMatchObject({
      reason: 'invalid',
    })

    expect(await storedUser()).toEqual(before)
  })

  it('reports a code that has been used since', async () => {
    const code = currentCode()
    await verifyAndConsumeSecondFactor(USER_ID, code, 'totp')
    await verifyAndConsumeSecondFactor(USER_ID, RECOVERY_CODES[0], 'recovery')

    expect(await checkSecondFactor(USER_ID, code, 'totp')).toMatchObject({ reason: 'replayed' })
    expect(await checkSecondFactor(USER_ID, RECOVERY_CODES[0], 'recovery')).toMatchObject({
      reason: 'invalid',
    })
  })
})
