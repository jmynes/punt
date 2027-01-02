/**
 * Why an SMTP server did not take a message: the real nodemailer against a
 * server on this machine that fails in each of the ways an admin meets.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closedPort, type FakeSmtp, startFakeSmtp } from '@/__tests__/utils/fake-smtp'
import { SmtpProvider } from '../providers/smtp-provider'
import type { EmailSettings } from '../types'

vi.setConfig({ testTimeout: 60_000 })

const PASSWORD = 'wrong-horse-battery'
const message = {
  to: 'ada@example.com',
  subject: 'Hi',
  html: '<a href="https://punt.example.com/reset-password?token=abc123">x</a>',
}

let server: FakeSmtp | null = null
let logged: string[]

function provider(port: number, overrides: Partial<EmailSettings> = {}) {
  return new SmtpProvider(
    {
      emailEnabled: true,
      emailProvider: 'smtp',
      emailFromAddress: 'punt@example.com',
      emailFromName: 'PUNT',
      smtpHost: '127.0.0.1',
      smtpPort: port,
      smtpUsername: 'mailer@example.com',
      smtpSecure: false,
      emailPasswordReset: true,
      emailWelcome: false,
      emailVerification: false,
      ...overrides,
    },
    { connect: 1500, reply: 1500 },
  )
}

beforeEach(() => {
  logged = []
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('EMAIL_SMTP_PASSWORD', PASSWORD)
  for (const method of ['debug', 'info', 'warn', 'error', 'log'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => {
      logged.push(args.join(' '))
    })
  }
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await server?.close()
  server = null
})

/** What must not be in the server log, whatever the mail server answered */
function expectNothingPrivateLogged() {
  const text = logged.join('\n')
  expect(text).not.toContain(PASSWORD)
  expect(text).not.toContain(Buffer.from(PASSWORD).toString('base64'))
  expect(text).not.toContain(Buffer.from(`\0mailer@example.com\0${PASSWORD}`).toString('base64'))
  expect(text).not.toContain('ada@example.com')
  expect(text).not.toContain('abc123')
}

describe('SmtpProvider names why a message was not sent', () => {
  it('delivers to a server that works, and logs nothing in production', async () => {
    server = await startFakeSmtp({ password: PASSWORD })
    expect(await provider(server.port).send(message)).toEqual({ success: true })
    expect(server.messages).toHaveLength(1)
    expect(logged).toEqual([])
  })

  it('connection refused', async () => {
    const result = await provider(await closedPort()).send(message)
    expect(result).toEqual({ success: false, error: 'connection_refused' })
    expect(logged.join('\n')).toContain('ECONNREFUSED')
  })

  it('host not found', async () => {
    // .invalid never resolves (RFC 6761)
    const result = await provider(25, { smtpHost: 'mail.invalid' }).send(message)
    expect(result).toEqual({ success: false, error: 'host_not_found' })
  })

  it('authentication failed, with the server text in the log but no credentials', async () => {
    server = await startFakeSmtp({ password: 'another password' })
    const result = await provider(server.port).send(message)
    expect(result).toEqual({ success: false, error: 'auth_failed' })
    expect(logged.join('\n')).toContain('535 5.7.8 Bad credentials')
    expectNothingPrivateLogged()
  })

  it('certificate not trusted', async () => {
    server = await startFakeSmtp({ selfSigned: true })
    const result = await provider(server.port, { smtpSecure: true }).send(message)
    expect(result).toEqual({ success: false, error: 'certificate_untrusted' })
  })

  it('TLS expected from a server that speaks plain text', async () => {
    server = await startFakeSmtp()
    const result = await provider(server.port, { smtpSecure: true }).send(message)
    expect(result).toEqual({ success: false, error: 'tls_failed' })
  })

  it('a server that never answers', async () => {
    server = await startFakeSmtp({ silent: true })
    const result = await provider(server.port).send(message)
    expect(result).toEqual({ success: false, error: 'timed_out' })
  })

  it.each([
    ['at MAIL FROM', { MAIL: '553 5.7.1 <punt@example.com> not owned by mailer' }],
    // Postfix answers MAIL FROM with ok and refuses the sender at RCPT TO
    ['at RCPT TO', { RCPT: '553 5.7.1 <punt@example.com>: Sender address rejected: not owned' }],
  ])('sender refused %s', async (_when, replies) => {
    server = await startFakeSmtp({ replies })
    const result = await provider(server.port).send(message)
    expect(result).toEqual({ success: false, error: 'sender_refused' })
    expectNothingPrivateLogged()
  })

  it('anything else is "other"; the log has the text without the recipient', async () => {
    server = await startFakeSmtp({
      replies: {
        RCPT: '550 5.1.1 <ada@example.com>: no such user (https://x.example.com/?token=abc123)',
      },
    })
    const result = await provider(server.port).send(message)
    expect(result).toEqual({ success: false, error: 'other' })
    expect(logged.join('\n')).toContain('no such user')
    expectNothingPrivateLogged()
  })
})
