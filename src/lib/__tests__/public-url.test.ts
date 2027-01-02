import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configuredOrigin, getPublicUrl } from '../public-url'

beforeEach(() => {
  for (const name of ['AUTH_URL', 'NEXTAUTH_URL', 'NEXT_PUBLIC_APP_URL', 'NEXT_PUBLIC_BASE_PATH']) {
    vi.stubEnv(name, '')
  }
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('getPublicUrl', () => {
  it('reads AUTH_URL, then NEXTAUTH_URL, then NEXT_PUBLIC_APP_URL, then localhost', () => {
    expect(getPublicUrl()).toBe('http://localhost:3000')
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://c.example.com')
    expect(getPublicUrl()).toBe('https://c.example.com')
    vi.stubEnv('NEXTAUTH_URL', 'https://b.example.com')
    expect(getPublicUrl()).toBe('https://b.example.com')
    vi.stubEnv('AUTH_URL', 'https://a.example.com')
    expect(getPublicUrl()).toBe('https://a.example.com')
  })

  it('treats a blank value as not set', () => {
    vi.stubEnv('AUTH_URL', '  ')
    vi.stubEnv('NEXTAUTH_URL', 'https://b.example.com')
    expect(getPublicUrl()).toBe('https://b.example.com')
  })

  it.each([
    ['https://punt.example.com', '', 'https://punt.example.com'],
    ['https://punt.example.com/', '', 'https://punt.example.com'],
    ['https://punt.example.com/api/auth', '', 'https://punt.example.com'],
    ['http://192.0.2.1:8080', '', 'http://192.0.2.1:8080'],
    ['https://example.com', '/punt', 'https://example.com/punt'],
    ['https://example.com/', '/punt', 'https://example.com/punt'],
    ['https://example.com/punt', '/punt', 'https://example.com/punt'],
    ['https://example.com/punt/api/auth', '/punt', 'https://example.com/punt'],
  ])('%s with base path "%s" is %s', (url, basePath, expected) => {
    vi.stubEnv('AUTH_URL', url)
    vi.stubEnv('NEXT_PUBLIC_BASE_PATH', basePath)
    expect(getPublicUrl()).toBe(expected)
  })

  it.each(['punt.example.com', 'punt.example.com:3000', 'ftp://example.com'])(
    'skips %s, which is no web address, and says so',
    (value) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.stubEnv('AUTH_URL', value)
      vi.stubEnv('NEXTAUTH_URL', 'https://b.example.com')
      expect(getPublicUrl()).toBe('https://b.example.com')
      expect(String(warn.mock.calls[0][0])).toContain('AUTH_URL')
    },
  )
})

describe('configuredOrigin', () => {
  it('has no default and no base path: Next.js adds the base path to metadata URLs itself', () => {
    vi.stubEnv('NEXT_PUBLIC_BASE_PATH', '/punt')
    expect(configuredOrigin()).toBeUndefined()
    vi.stubEnv('AUTH_URL', 'https://example.com/punt/api/auth')
    expect(configuredOrigin()).toBe('https://example.com')
  })
})
