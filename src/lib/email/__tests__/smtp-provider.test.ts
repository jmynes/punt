import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SmtpProvider } from '../providers/smtp-provider'
import type { EmailSettings } from '../types'

const sendMail = vi.fn()
const createTransport = vi.fn((..._args: unknown[]) => ({ sendMail }))

vi.mock('nodemailer', () => ({
  default: { createTransport: (...a: unknown[]) => createTransport(...a) },
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))

function settings(overrides: Partial<EmailSettings> = {}): EmailSettings {
  return {
    emailEnabled: true,
    emailProvider: 'smtp',
    emailFromAddress: 'from@x.com',
    emailFromName: 'Sender',
    smtpHost: 'smtp.x.com',
    smtpPort: 587,
    smtpUsername: 'user',
    smtpSecure: true,
    emailPasswordReset: true,
    emailWelcome: false,
    emailVerification: false,
    ...overrides,
  }
}

const message = { to: 'a@b.com', subject: 'Hi', html: '<p>hi</p>' }

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('EMAIL_SMTP_PASSWORD', 'secret')
})
afterEach(() => vi.unstubAllEnvs())

describe('SmtpProvider configuration', () => {
  it('is configured with host, from address, and a password', () => {
    expect(new SmtpProvider(settings()).isConfigured()).toBe(true)
  })

  it('is not configured without a password', () => {
    vi.stubEnv('EMAIL_SMTP_PASSWORD', '')
    expect(new SmtpProvider(settings()).isConfigured()).toBe(false)
  })

  it('does not build a transporter without host or password', () => {
    vi.stubEnv('EMAIL_SMTP_PASSWORD', '')
    new SmtpProvider(settings())
    expect(createTransport).not.toHaveBeenCalled()
  })
})

describe('SmtpProvider.send', () => {
  it('sends and reports success', async () => {
    sendMail.mockResolvedValue({ messageId: 'mid-1' })
    const result = await new SmtpProvider(settings()).send(message)
    expect(result).toEqual({ success: true })
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'a@b.com', subject: 'Hi', from: '"Sender" <from@x.com>' }),
    )
  })

  it('reports a failure when the transporter is not configured', async () => {
    vi.stubEnv('EMAIL_SMTP_PASSWORD', '')
    expect(await new SmtpProvider(settings()).send(message)).toEqual({
      success: false,
      error: 'other',
    })
  })

  it('reports a failure when sendMail throws', async () => {
    sendMail.mockRejectedValue(new Error('smtp down'))
    expect(await new SmtpProvider(settings()).send(message)).toEqual({
      success: false,
      error: 'other',
    })
  })
})
