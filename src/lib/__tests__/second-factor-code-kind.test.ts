/**
 * Telling a recovery code from an authenticator code when the request does not
 * say which it sent (POST /api/me/2fa/disable and .../recovery-codes/regenerate
 * accept both forms).
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ db: {} }))

import { looksLikeRecoveryCode } from '../second-factor'

describe('looksLikeRecoveryCode', () => {
  it.each(['ABCDE-12345', 'abcde-12345', ' AbCdE-12345 ', 'ABCDE12345', '00000-00000'])(
    'takes "%s" for a recovery code',
    (code) => {
      expect(looksLikeRecoveryCode(code)).toBe(true)
    },
  )

  // A mistyped authenticator code is answered as one, not as a wrong recovery code
  it.each([
    '123456',
    '12345',
    '1234567',
    'abcdef',
    '12 456',
    '',
    '   ',
    'ABCDE-1234',
    'ABCDE-123456',
  ])('does not take "%s" for a recovery code', (code) => {
    expect(looksLikeRecoveryCode(code)).toBe(false)
  })

  it('does not take a missing code for one', () => {
    expect(looksLikeRecoveryCode(undefined)).toBe(false)
  })
})
