import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import {
  getAppName,
  getAppUrl,
  getEmailSettings,
  isEmailEnabled,
  isEmailFeatureEnabled,
} from '../settings'

vi.mock('@/lib/db', () => ({
  db: { systemSettings: { findUnique: vi.fn() } },
}))

const mockFindUnique = vi.mocked(db.systemSettings.findUnique)

function settings(overrides: Record<string, unknown> = {}) {
  return {
    id: 'system-settings',
    emailEnabled: true,
    emailProvider: 'smtp',
    emailFromAddress: 'from@x.com',
    emailFromName: 'Sender',
    smtpHost: 'smtp.x.com',
    smtpPort: 587,
    smtpUsername: 'user',
    smtpSecure: true,
    emailPasswordReset: true,
    emailVerification: false,
    ...overrides,
  }
}

beforeEach(() => vi.clearAllMocks())

describe('getEmailSettings', () => {
  it('maps stored settings through', async () => {
    mockFindUnique.mockResolvedValue(settings() as never)
    const result = await getEmailSettings()
    expect(result.emailProvider).toBe('smtp')
    expect(result.emailFromAddress).toBe('from@x.com')
  })

  it('falls back to defaults for an invalid provider and blank fields', async () => {
    mockFindUnique.mockResolvedValue(
      settings({ emailProvider: 'bogus', emailFromName: '', smtpHost: '' }) as never,
    )
    const result = await getEmailSettings()
    expect(result.emailProvider).toBe('none')
    expect(result.emailFromName).toBe('PUNT')
    expect(result.smtpHost).toBe('')
  })
})

describe('isEmailEnabled', () => {
  it('is true only when enabled and a provider is set', async () => {
    mockFindUnique.mockResolvedValue(settings() as never)
    expect(await isEmailEnabled()).toBe(true)

    mockFindUnique.mockResolvedValue(settings({ emailProvider: 'none' }) as never)
    expect(await isEmailEnabled()).toBe(false)

    mockFindUnique.mockResolvedValue(settings({ emailEnabled: false }) as never)
    expect(await isEmailEnabled()).toBe(false)
  })
})

describe('isEmailFeatureEnabled', () => {
  it('returns false when email is disabled overall', async () => {
    mockFindUnique.mockResolvedValue(settings({ emailEnabled: false }) as never)
    expect(await isEmailFeatureEnabled('passwordReset')).toBe(false)
  })

  it('reflects the per-feature flags', async () => {
    mockFindUnique.mockResolvedValue(settings({ emailPasswordReset: true }) as never)
    expect(await isEmailFeatureEnabled('passwordReset')).toBe(true)
    expect(await isEmailFeatureEnabled('verification')).toBe(false)
  })
})

describe('the console provider', () => {
  afterEach(() => vi.unstubAllEnvs())

  const features = ['passwordReset', 'verification'] as const
  const all = { emailProvider: 'console', emailPasswordReset: true, emailVerification: true }

  it('counts as email in development', async () => {
    mockFindUnique.mockResolvedValue(settings(all) as never)
    expect(await isEmailEnabled()).toBe(true)
    for (const feature of features) expect(await isEmailFeatureEnabled(feature)).toBe(true)
  })

  it('counts as no email in production: nothing may wait for a mail it does not send', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    mockFindUnique.mockResolvedValue(settings(all) as never)
    expect(await isEmailEnabled()).toBe(false)
    for (const feature of features) expect(await isEmailFeatureEnabled(feature)).toBe(false)
  })
})

describe('environment helpers', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('getAppUrl combines base URL and basePath', () => {
    vi.stubEnv('AUTH_URL', '')
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.com')
    vi.stubEnv('NEXT_PUBLIC_BASE_PATH', '/punt')
    expect(getAppUrl()).toBe('https://app.example.com/punt')
  })

  it('getAppUrl falls back to localhost', () => {
    vi.stubEnv('AUTH_URL', '')
    vi.stubEnv('NEXTAUTH_URL', '')
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '')
    vi.stubEnv('NEXT_PUBLIC_BASE_PATH', '')
    expect(getAppUrl()).toBe('http://localhost:3000')
  })

  it('getAppName uses the env override or default', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_NAME', 'MyTracker')
    expect(getAppName()).toBe('MyTracker')
    vi.stubEnv('NEXT_PUBLIC_APP_NAME', '')
    expect(getAppName()).toBe('PUNT')
  })
})
