import { NextResponse } from 'next/server'
import type { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import {
  checkTotpToken,
  decryptTotpSecret,
  markRecoveryCodeUsed,
  totpStepStart,
  verifyRecoveryCode,
} from '@/lib/totp'

/**
 * Which kind of code the caller was given:
 * - `totp`: a six-digit code from an authenticator app
 * - `recovery`: one of the account's recovery codes
 * - `either`: not known. It is tried as an authenticator code first and, if it
 *   is not a valid one, as a recovery code.
 */
export type SecondFactorKind = 'totp' | 'recovery' | 'either'

export type SecondFactorMethod = 'totp' | 'recovery'

export type SecondFactorFailureReason =
  /** Wrong code, or a recovery code that was used before. */
  | 'invalid'
  /** Meant as an authenticator code, but not six digits. To be treated as a wrong code. */
  | 'malformed'
  /**
   * A correct authenticator code that may not be used (again): this code, or a
   * later one, has already been accepted.
   */
  | 'replayed'
  /** The account does not have two-factor authentication switched on. */
  | 'not-enabled'
  /** A recovery code was given, but the account has none stored. */
  | 'no-recovery-codes'

export interface SecondFactorFailure {
  ok: false
  reason: SecondFactorFailureReason
  /** The kind of code the failure is about. */
  method: SecondFactorMethod
}

export type SecondFactorResult = { ok: true; method: SecondFactorMethod } | SecondFactorFailure

function failure(
  reason: SecondFactorFailureReason,
  method: SecondFactorMethod,
): SecondFactorResult {
  return { ok: false, reason, method }
}

async function evaluate(
  userId: string,
  code: string,
  kind: SecondFactorKind,
  consume: boolean,
): Promise<SecondFactorResult> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      totpEnabled: true,
      totpSecret: true,
      totpRecoveryCodes: true,
      totpLastUsedAt: true,
    },
  })

  if (!user?.totpEnabled || !user.totpSecret) {
    return failure('not-enabled', kind === 'recovery' ? 'recovery' : 'totp')
  }

  if (kind !== 'recovery') {
    const totp = await evaluateTotp(userId, code, user.totpSecret, user.totpLastUsedAt, consume)
    // With `either`, a code that is not a valid authenticator code may still be
    // a recovery code. A replayed one is a real authenticator code: stop there.
    const tryRecoveryCode =
      kind === 'either' && !totp.ok && totp.reason !== 'replayed' && !!user.totpRecoveryCodes
    if (!tryRecoveryCode) {
      return totp
    }
  }

  const recovery = await evaluateRecoveryCode(userId, code, user.totpRecoveryCodes, consume)
  if (kind === 'either' && !recovery.ok) {
    // Neither kind matched: nothing says the code was meant as a recovery code
    return failure('invalid', 'totp')
  }
  return recovery
}

async function evaluateTotp(
  userId: string,
  code: string,
  encryptedSecret: string,
  lastUsedAt: Date | null,
  consume: boolean,
): Promise<SecondFactorResult> {
  const check = checkTotpToken(code, decryptTotpSecret(encryptedSecret))
  if (check.status !== 'valid') {
    return failure(check.status, 'totp')
  }

  // `totpLastUsedAt` holds the start of the time step of the last accepted
  // code. Only a code from a later step is accepted (RFC 6238 section 5.2):
  // the verifier allows neighbouring steps, so one code stays valid for up to
  // 90 seconds and must be recognised by its own step, not by the time of day.
  const stepStart = totpStepStart(check.timeStep)
  if (lastUsedAt && lastUsedAt.getTime() >= stepStart.getTime()) {
    return failure('replayed', 'totp')
  }

  if (consume) {
    // Compare-and-set: the write applies only while no code of this step or a
    // later one has been accepted, so of several simultaneous uses of one code
    // exactly one gets through. The row lock makes them take turns, and each
    // re-checks the condition against what the one before it committed.
    const accepted = await db.user.updateMany({
      where: {
        id: userId,
        totpEnabled: true,
        totpSecret: encryptedSecret,
        OR: [{ totpLastUsedAt: null }, { totpLastUsedAt: { lt: stepStart } }],
      },
      data: { totpLastUsedAt: stepStart },
    })
    if (accepted.count === 0) {
      return failure('replayed', 'totp')
    }
  }

  return { ok: true, method: 'totp' }
}

async function evaluateRecoveryCode(
  userId: string,
  code: string,
  storedCodes: Prisma.JsonValue | null,
  consume: boolean,
): Promise<SecondFactorResult> {
  if (!storedCodes) {
    return failure('no-recovery-codes', 'recovery')
  }

  const matchIndex = await verifyRecoveryCode(code, storedCodes)
  if (matchIndex === -1) {
    return failure('invalid', 'recovery')
  }

  if (consume) {
    // Compare-and-set: the write applies only while the stored codes are still
    // the ones verified above, so simultaneous uses of one code cannot all get
    // through, and a concurrent change (another code used, codes regenerated,
    // two-factor switched off) is never overwritten.
    const consumed = await db.user.updateMany({
      where: { id: userId, totpEnabled: true, totpRecoveryCodes: { equals: storedCodes } },
      data: { totpRecoveryCodes: markRecoveryCodeUsed(storedCodes, matchIndex) },
    })
    if (consumed.count === 0) {
      return failure('invalid', 'recovery')
    }
  }

  return { ok: true, method: 'recovery' }
}

/**
 * Verify a second-factor code and use it up, in one step that is safe under
 * concurrency: a code that gets `ok` here can never get `ok` again, however
 * many requests present it and wherever they present it (sign-in or any
 * re-authenticated action).
 *
 * - An authenticator code is accepted only if it belongs to a later time step
 *   than the last accepted one; accepting it records its step.
 * - A recovery code is accepted once; accepting it clears it from the account.
 *   It does not touch the authenticator's time step.
 *
 * This is the only place that should accept a second factor. The code is used
 * as given: trim or upper-case a recovery code first if the caller wants to be
 * lenient about how it was typed.
 */
export function verifyAndConsumeSecondFactor(
  userId: string,
  code: string,
  kind: SecondFactorKind,
): Promise<SecondFactorResult> {
  return evaluate(userId, code, kind, true)
}

/**
 * Say what verifyAndConsumeSecondFactor() would answer, without using the code
 * up. For pre-checks only (the login form asks before it signs in): whatever
 * this says, nothing has been authorised until the code is consumed.
 */
export function checkSecondFactor(
  userId: string,
  code: string,
  kind: SecondFactorKind,
): Promise<SecondFactorResult> {
  return evaluate(userId, code, kind, false)
}

/**
 * The 401 answer of a re-authenticated route (password plus second factor
 * before a sensitive action) for a code that was not accepted.
 */
export function reauthSecondFactorError(result: SecondFactorFailure): NextResponse {
  return NextResponse.json({ error: reauthSecondFactorMessage(result) }, { status: 401 })
}

function reauthSecondFactorMessage({ reason, method }: SecondFactorFailure): string {
  if (reason === 'replayed') {
    return 'This code was already used. Please wait for a new code.'
  }
  if (reason === 'no-recovery-codes') {
    return 'No recovery codes available'
  }
  return method === 'recovery' ? 'Invalid recovery code' : 'Invalid 2FA code'
}

/**
 * For requests that carry a code without saying which kind it is: whether it
 * has the shape of a recovery code (`XXXXX-XXXXX`, in any case, with or
 * without the dash). Anything else is treated as an authenticator code, so a
 * mistyped one is answered as such.
 */
export function looksLikeRecoveryCode(code: string | undefined): boolean {
  return typeof code === 'string' && /^[0-9a-z]{5}-?[0-9a-z]{5}$/i.test(code.trim())
}
