import { afterEach, describe, expect, it, vi } from 'vitest'
import { encryptAnthropicKey, readAnthropicKey, storedFormOfAnthropicKey } from '../anthropic-key'
import { decryptSession, encryptSession } from '../encryption'

const KEY = 'sk-ant-test-0123456789'

afterEach(() => vi.unstubAllEnvs())

describe('the stored Anthropic API key', () => {
  it('is encrypted and can be read back', () => {
    const stored = encryptAnthropicKey(KEY)
    expect(stored).not.toContain('sk-ant')
    expect(readAnthropicKey(stored)).toBe(KEY)
  })

  it('is read as it is when it was stored before keys were encrypted', () => {
    expect(readAnthropicKey(KEY)).toBe(KEY)
  })

  it('counts as missing when there is none or another server encrypted it', () => {
    const stored = encryptAnthropicKey(KEY)
    vi.stubEnv('AUTH_SECRET', 'the-secret-of-another-server')
    expect(readAnthropicKey(stored)).toBeNull()
    expect(readAnthropicKey(null)).toBeNull()
    expect(readAnthropicKey('damaged')).toBeNull()
  })

  it('is encrypted on the way in from a backup, once', () => {
    const stored = storedFormOfAnthropicKey(KEY)
    expect(readAnthropicKey(stored)).toBe(KEY)
    expect(stored).not.toBe(KEY)
    expect(storedFormOfAnthropicKey(stored)).toBe(stored)
    expect(storedFormOfAnthropicKey(null)).toBeNull()
  })
})

describe('the secret chat credentials are encrypted with', () => {
  it('can be given its own variable later without losing what is stored', () => {
    const before = encryptSession('value')
    vi.stubEnv('SESSION_ENCRYPTION_SECRET', 'a-secret-of-its-own')
    expect(decryptSession(before)).toBe('value')

    const after = encryptSession('value')
    vi.stubEnv('SESSION_ENCRYPTION_SECRET', '')
    expect(() => decryptSession(after)).toThrow()
  })
})
