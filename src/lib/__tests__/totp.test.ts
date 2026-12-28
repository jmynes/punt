import { generateSync } from 'otplib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  checkTotpToken,
  countRemainingRecoveryCodes,
  decryptTotpSecret,
  encryptTotpSecret,
  generateRecoveryCodes,
  generateTotpKeyUri,
  generateTotpSecret,
  hashRecoveryCodes,
  markRecoveryCodeUsed,
  reencryptTotpSecret,
  TOTP_STEP_SECONDS,
  totpStepStart,
  verifyRecoveryCode,
  verifyTotpToken,
} from '../totp'

// Deterministic, fast password hashing for the recovery-code tests.
vi.mock('@/lib/password', () => ({
  hashPassword: vi.fn(async (s: string) => `hashed:${s}`),
  verifyPassword: vi.fn(async (plain: string, hash: string) => hash === `hashed:${plain}`),
}))

beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', 'test-auth-secret-value')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('TOTP secret encryption', () => {
  it('round-trips a secret through encrypt/decrypt', () => {
    const enc = encryptTotpSecret('JBSWY3DPEHPK3PXP')
    expect(enc.split(':')).toHaveLength(3)
    expect(decryptTotpSecret(enc)).toBe('JBSWY3DPEHPK3PXP')
  })

  it('produces a different ciphertext each time (random IV)', () => {
    expect(encryptTotpSecret('SECRET')).not.toBe(encryptTotpSecret('SECRET'))
  })

  it('throws without AUTH_SECRET', () => {
    vi.stubEnv('AUTH_SECRET', '')
    expect(() => encryptTotpSecret('SECRET')).toThrow(/AUTH_SECRET/)
  })

  it('rejects a malformed encrypted secret', () => {
    expect(() => decryptTotpSecret('not-valid')).toThrow(/Invalid encrypted TOTP secret format/)
  })

  it('reencrypts from an old AUTH_SECRET to the current one', () => {
    const oldKeyEnc = (() => {
      vi.stubEnv('AUTH_SECRET', 'old-secret')
      return encryptTotpSecret('PORTABLE')
    })()
    vi.stubEnv('AUTH_SECRET', 'new-secret')
    const reenc = reencryptTotpSecret(oldKeyEnc, 'old-secret')
    expect(decryptTotpSecret(reenc)).toBe('PORTABLE')
  })

  it('reencrypt rejects a malformed secret', () => {
    expect(() => reencryptTotpSecret('bad', 'old')).toThrow(/Invalid encrypted TOTP secret format/)
  })
})

describe('TOTP secret + URI generation', () => {
  it('generates a non-empty secret', () => {
    expect(generateTotpSecret().length).toBeGreaterThan(0)
  })

  it('builds a key URI containing the issuer, label and secret', () => {
    const uri = generateTotpKeyUri('JBSWY3DPEHPK3PXP', 'alice', 'PUNT')
    expect(uri).toContain('otpauth://')
    expect(uri).toContain('PUNT')
    expect(uri).toContain('alice')
  })

  it('rejects an obviously-wrong token', () => {
    expect(verifyTotpToken('000000', generateTotpSecret())).toBe(false)
  })
})

describe('verifyTotpToken', () => {
  it('accepts the current code', () => {
    const secret = generateTotpSecret()
    expect(verifyTotpToken(generateSync({ secret }), secret)).toBe(true)
  })

  it.each(['12345', '1234567', 'abcdef', '12 456', ' 123456', ''])(
    'treats a code that is not six digits as invalid instead of throwing: "%s"',
    (token) => {
      expect(verifyTotpToken(token, generateTotpSecret())).toBe(false)
    },
  )
})

describe('checkTotpToken', () => {
  // A window start well away from the real clock, so nothing depends on "now"
  const WINDOW_START = Date.UTC(2026, 11, 28, 10, 0, 0)
  const STEP_MS = TOTP_STEP_SECONDS * 1000
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'

  function codeAt(time: number) {
    return generateSync({ secret, epoch: Math.floor(time / 1000) })
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(WINDOW_START + 10_000)
  })

  it('reports the time step of the current code', () => {
    const result = checkTotpToken(codeAt(WINDOW_START), secret)

    expect(result).toEqual({ status: 'valid', timeStep: WINDOW_START / STEP_MS })
  })

  it('reports the step the code belongs to, not the step the clock is in', () => {
    const previous = checkTotpToken(codeAt(WINDOW_START - STEP_MS), secret)
    const next = checkTotpToken(codeAt(WINDOW_START + STEP_MS), secret)

    expect(previous).toEqual({ status: 'valid', timeStep: WINDOW_START / STEP_MS - 1 })
    expect(next).toEqual({ status: 'valid', timeStep: WINDOW_START / STEP_MS + 1 })
  })

  it('gives the same step for one code on both sides of a window boundary', () => {
    const code = codeAt(WINDOW_START)

    vi.setSystemTime(WINDOW_START + 29_000)
    const before = checkTotpToken(code, secret)
    vi.setSystemTime(WINDOW_START + 31_000)
    const after = checkTotpToken(code, secret)

    expect(before).toEqual({ status: 'valid', timeStep: WINDOW_START / STEP_MS })
    expect(after).toEqual(before)
  })

  it('rejects a code from two windows away', () => {
    expect(checkTotpToken(codeAt(WINDOW_START - 2 * STEP_MS), secret)).toEqual({
      status: 'invalid',
    })
    expect(checkTotpToken(codeAt(WINDOW_START + 2 * STEP_MS), secret)).toEqual({
      status: 'invalid',
    })
  })

  it('rejects a wrong code', () => {
    const wrong = codeAt(WINDOW_START) === '000000' ? '000001' : '000000'
    // One chance in a few hundred thousand that it matches a neighbouring window
    const neighbours = [codeAt(WINDOW_START - STEP_MS), codeAt(WINDOW_START + STEP_MS)]
    if (neighbours.includes(wrong)) return

    expect(checkTotpToken(wrong, secret)).toEqual({ status: 'invalid' })
  })

  it.each(['12345', '1234567', 'abcdef', '12 456', ' 123456', '', '１２３４５６'])(
    'reports a code that is not six digits as malformed: "%s"',
    (token) => {
      expect(checkTotpToken(token, secret)).toEqual({ status: 'malformed' })
    },
  )
})

describe('totpStepStart', () => {
  it('is the moment a time step begins', () => {
    const start = Date.UTC(2026, 11, 28, 10, 0, 30)

    expect(totpStepStart(start / 1000 / TOTP_STEP_SECONDS)).toEqual(new Date(start))
  })
})

describe('recovery codes', () => {
  it('generates codes in XXXXX-XXXXX format', () => {
    const codes = generateRecoveryCodes(3)
    expect(codes).toHaveLength(3)
    for (const code of codes) {
      expect(code).toMatch(/^[0-9A-F]{5}-[0-9A-F]{5}$/)
    }
  })

  it('hashes each code', async () => {
    const hashed = await hashRecoveryCodes(['ABCDE-12345'])
    expect(hashed).toEqual(['hashed:ABCDE-12345'])
  })

  it('verifyRecoveryCode returns the matching index, skipping used codes', async () => {
    const stored = ['', 'hashed:GOOD-CODE0', 'hashed:OTHER-CODE1']
    expect(await verifyRecoveryCode('GOOD-CODE0', stored)).toBe(1)
    expect(await verifyRecoveryCode('NOPE', stored)).toBe(-1)
  })

  it('verifyRecoveryCode coerces a legacy JSON-string array', async () => {
    const stored = JSON.stringify(['hashed:GOOD-CODE0'])
    expect(await verifyRecoveryCode('GOOD-CODE0', stored)).toBe(0)
  })

  it('markRecoveryCodeUsed clears the code at the index', () => {
    const updated = markRecoveryCodeUsed(['a', 'b', 'c'], 1)
    expect(updated).toEqual(['a', '', 'c'])
  })

  it('markRecoveryCodeUsed leaves the array it was given untouched', () => {
    const stored = ['a', 'b', 'c']
    markRecoveryCodeUsed(stored, 1)
    expect(stored).toEqual(['a', 'b', 'c'])
  })

  it('countRemainingRecoveryCodes counts the unused codes', () => {
    expect(countRemainingRecoveryCodes(['a', '', 'c'])).toBe(2)
    expect(countRemainingRecoveryCodes('garbage')).toBe(0)
  })
})
