import { Resend } from 'resend'
import { logger } from '@/lib/logger'
import { connectionFailureCause, type EmailFailureCause, logEmailFailure } from '../failure'
import type { EmailMessage, EmailProvider, EmailSettings, ProviderResult } from '../types'
import { sanitizeEmailDisplayName } from '../types'

/** How long to wait for the API, in milliseconds */
const TIMEOUT = 20_000

const API_KEY_ERRORS = [
  'missing_api_key',
  'invalid_api_key',
  'restricted_api_key',
  'suspended_api_key',
  'invalid_permission',
  'invalid_access',
]

interface ResendError {
  name?: string
  message?: string
  statusCode?: number | null
}

/** The cause of an error the API answered with. */
function resendFailureCause({ name = '', message = '', statusCode }: ResendError) {
  if (statusCode === 401 || API_KEY_ERRORS.includes(name)) return 'auth_failed'
  // 403 with a valid key: the domain is not verified, or the sender is
  // Resend's test address, which may write to the account's owner only
  if (statusCode === 403 || name === 'invalid_from_address') return 'sender_refused'
  if (/invalid `from` field/i.test(message)) return 'sender_refused'
  return 'other'
}

/**
 * Resend email provider
 * API key must be set via EMAIL_RESEND_API_KEY environment variable
 */
export class ResendProvider implements EmailProvider {
  readonly name = 'resend'
  private client: Resend | null = null
  private settings: EmailSettings
  private timeout: number

  constructor(settings: EmailSettings, timeout = TIMEOUT) {
    this.settings = settings
    this.timeout = timeout
    this.initClient()
  }

  private initClient(): void {
    const apiKey = process.env.EMAIL_RESEND_API_KEY

    if (!apiKey) {
      this.client = null
      return
    }

    this.client = new Resend(apiKey)
  }

  async send(message: EmailMessage): Promise<ProviderResult> {
    if (!this.client) {
      logger.error('Resend is not configured')
      return { success: false, error: 'other' }
    }

    const signal = AbortSignal.timeout(this.timeout)
    try {
      const sanitizedName = sanitizeEmailDisplayName(this.settings.emailFromName)
      // Quote the display name for RFC 5322 compliance and consistency with SMTP
      const from = sanitizedName
        ? `"${sanitizedName}" <${this.settings.emailFromAddress}>`
        : this.settings.emailFromAddress

      const { data, error } = await this.client.emails.send(
        {
          from,
          to: Array.isArray(message.to) ? message.to : [message.to],
          subject: message.subject,
          html: message.html,
          text: message.text,
          replyTo: message.replyTo,
        },
        { signal },
      )

      if (error) {
        // Without a status there was no answer, and the SDK does not say why
        if (error.statusCode === null && error.name === 'application_error') {
          return this.failed(signal.aborted ? signal.reason : await this.connectionError())
        }
        return this.failed(error, resendFailureCause(error))
      }

      logger.info(`Email sent via Resend: ${data?.id}`)
      return { success: true }
    } catch (error) {
      return this.failed(error)
    }
  }

  /**
   * Why the API cannot be reached: connect once more and keep the error, which
   * the SDK drops. Sends neither the message nor the key. Undefined when the
   * connection works this time.
   */
  private async connectionError(): Promise<unknown> {
    try {
      await fetch(this.client?.baseUrl ?? '', {
        method: 'HEAD',
        signal: AbortSignal.timeout(this.timeout),
      })
      return undefined
    } catch (error) {
      return error
    }
  }

  private failed(
    error: unknown,
    cause: EmailFailureCause = connectionFailureCause(error),
  ): ProviderResult {
    const { name, message, statusCode } = (error ?? {}) as ResendError
    const { code, message: reason } = ((error as Error | undefined)?.cause ?? {}) as {
      code?: string
      message?: string
    }
    logEmailFailure(
      this.name,
      cause,
      { error: message ?? 'No answer from the API', name, statusCode, code, reason },
      [process.env.EMAIL_RESEND_API_KEY ?? ''],
    )
    return { success: false, error: cause }
  }

  isConfigured(): boolean {
    return !!process.env.EMAIL_RESEND_API_KEY && !!this.settings.emailFromAddress
  }
}
