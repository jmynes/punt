import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closedPort } from '@/__tests__/utils/fake-smtp'
import { ForbiddenError } from '@/lib/api-errors'
import { requireSystemAdmin } from '@/lib/auth-helpers'
import { POST } from '../route'

const settings = vi.hoisted(() => ({
  emailEnabled: true,
  emailProvider: 'smtp',
  emailFromAddress: 'punt@example.com',
  emailFromName: 'PUNT',
  smtpHost: '127.0.0.1',
  smtpPort: 0,
  smtpUsername: '',
  smtpSecure: false,
}))

vi.mock('@/lib/auth-helpers', () => ({ requireSystemAdmin: vi.fn() }))
vi.mock('@/lib/rate-limit', async () =>
  (await import('@/__tests__/utils/rate-limit-mock')).mockRateLimitModule(),
)
vi.mock('@/lib/system-settings', () => ({
  getOrCreateSystemSettingsRow: vi.fn(async () => settings),
}))

const post = () =>
  POST(
    new Request('http://localhost/api/admin/settings/email/test', {
      method: 'POST',
      body: JSON.stringify({ email: 'ada@example.com' }),
    }),
  )

beforeEach(async () => {
  vi.stubEnv('EMAIL_SMTP_PASSWORD', 'secret-password')
  settings.emailProvider = 'smtp'
  settings.smtpPort = await closedPort()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('POST /api/admin/settings/email/test', () => {
  it('tells a system admin why the message was not sent, not what the server said', async () => {
    vi.mocked(requireSystemAdmin).mockResolvedValue({ id: 'admin' } as never)
    const response = await post()
    expect(response.status).toBe(500)
    const body = await response.json()
    expect(body).toEqual({
      error: expect.stringContaining('Connection refused'),
      cause: 'connection_refused',
    })
    expect(JSON.stringify(body)).not.toContain('ECONNREFUSED')
  })

  it('refuses the console provider in production, and prints nothing of the mail', async () => {
    vi.mocked(requireSystemAdmin).mockResolvedValue({ id: 'admin' } as never)
    vi.stubEnv('NODE_ENV', 'production')
    settings.emailProvider = 'console'
    const printed = (['log', 'info', 'warn', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    )
    const response = await post()
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      error: expect.stringContaining('development only'),
      cause: 'development_only',
    })
    const lines = [...printed, vi.mocked(console.error)].flatMap((spy) => spy.mock.calls.flat())
    expect(lines.join()).toContain('development_only')
    expect(lines.join()).not.toMatch(/ada@example\.com|<html/)
  })

  it('tells nobody else anything', async () => {
    vi.mocked(requireSystemAdmin).mockRejectedValue(new ForbiddenError('Admins only'))
    const response = await post()
    expect(response.status).toBe(403)
    expect(await response.json()).not.toHaveProperty('cause')
  })
})
