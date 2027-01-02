import type { Transporter } from 'nodemailer'
import nodemailer from 'nodemailer'
import { logger } from '@/lib/logger'
import { connectionFailureCause, type EmailFailureCause, logEmailFailure } from '../failure'
import type { EmailMessage, EmailProvider, EmailSettings, ProviderResult } from '../types'
import { sanitizeEmailDisplayName } from '../types'

/**
 * How long to wait, in milliseconds. Nodemailer's own limits (up to ten
 * minutes) outlast the request of the admin who waits for a test email.
 */
const TIMEOUTS = {
  /** Until the server has been found, connected to and has greeted */
  connect: 10_000,
  /** For each answer after that */
  reply: 30_000,
}

interface SmtpError extends Error {
  code?: string
  originalCode?: string
  command?: string
  response?: string
  responseCode?: number
}

function smtpFailureCause(error: SmtpError): EmailFailureCause {
  const cause = connectionFailureCause(error)
  if (cause !== 'other') return cause
  if (error.code === 'EAUTH' || error.code === 'ENOAUTH') return 'auth_failed'
  if (error.code === 'EENVELOPE') {
    if (error.command === 'MAIL FROM') return 'sender_refused'
    // Postfix, for one, says so only when it is told the recipient
    if (/sender address rejected/i.test(error.response ?? '')) return 'sender_refused'
  }
  return 'other'
}

/**
 * SMTP email provider using Nodemailer
 */
export class SmtpProvider implements EmailProvider {
  readonly name = 'smtp'
  private transporter: Transporter | null = null
  private settings: EmailSettings
  private timeouts: typeof TIMEOUTS

  constructor(settings: EmailSettings, timeouts = TIMEOUTS) {
    this.settings = settings
    this.timeouts = timeouts
    this.initTransporter()
  }

  private get username(): string {
    return this.settings.smtpUsername || this.settings.emailFromAddress
  }

  private initTransporter(): void {
    const password = process.env.EMAIL_SMTP_PASSWORD

    if (!this.settings.smtpHost || !password) {
      this.transporter = null
      return
    }

    this.transporter = nodemailer.createTransport({
      host: this.settings.smtpHost,
      port: this.settings.smtpPort,
      secure: this.settings.smtpSecure,
      auth: {
        user: this.username,
        pass: password,
      },
      dnsTimeout: this.timeouts.connect,
      connectionTimeout: this.timeouts.connect,
      greetingTimeout: this.timeouts.connect,
      socketTimeout: this.timeouts.reply,
    })
  }

  async send(message: EmailMessage): Promise<ProviderResult> {
    if (!this.transporter) {
      logger.error('SMTP is not configured')
      return { success: false, error: 'other' }
    }

    try {
      const sanitizedName = sanitizeEmailDisplayName(this.settings.emailFromName)
      const from = sanitizedName
        ? `"${sanitizedName}" <${this.settings.emailFromAddress}>`
        : this.settings.emailFromAddress

      const result = await this.transporter.sendMail({
        from,
        to: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
        replyTo: message.replyTo,
      })

      logger.info(`Email sent via SMTP: ${result.messageId}`)
      return { success: true }
    } catch (thrown) {
      const error: SmtpError = thrown instanceof Error ? thrown : new Error(String(thrown))
      const cause = smtpFailureCause(error)
      const { message: text, code, originalCode, command, responseCode } = error
      // The message holds the server's answer (`response`) already
      logEmailFailure(
        this.name,
        cause,
        { error: text, code, originalCode, command, responseCode },
        this.secrets(),
      )
      return { success: false, error: cause }
    }
  }

  /** The credentials in every form the SMTP dialogue has them in. */
  private secrets(): string[] {
    const password = process.env.EMAIL_SMTP_PASSWORD ?? ''
    const base64 = (text: string) => Buffer.from(text).toString('base64')
    return [
      password,
      base64(password),
      this.username,
      base64(this.username),
      base64(`\0${this.username}\0${password}`),
    ]
  }

  isConfigured(): boolean {
    return (
      !!this.settings.smtpHost &&
      !!this.settings.emailFromAddress &&
      !!process.env.EMAIL_SMTP_PASSWORD
    )
  }
}
