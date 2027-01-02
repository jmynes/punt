import { logger } from '@/lib/logger'
import { logEmailFailure } from '../failure'
import type { EmailMessage, EmailProvider, ProviderResult } from '../types'

/**
 * Console email provider - logs emails to console. For development and tests
 * only: in production it refuses, and prints nothing, because a mail holds
 * addresses and links that work (a password reset).
 */
export class ConsoleProvider implements EmailProvider {
  readonly name = 'console'

  async send(message: EmailMessage): Promise<ProviderResult> {
    if (process.env.NODE_ENV === 'production') {
      logEmailFailure(this.name, 'development_only', {}, [])
      return { success: false, error: 'development_only' }
    }

    const recipients = Array.isArray(message.to) ? message.to.join(', ') : message.to

    logger.info('='.repeat(60))
    logger.info('EMAIL SENT (Console Provider)')
    logger.info('='.repeat(60))
    logger.info(`To: ${recipients}`)
    logger.info(`Subject: ${message.subject}`)
    if (message.replyTo) {
      logger.info(`Reply-To: ${message.replyTo}`)
    }
    logger.info('-'.repeat(60))
    logger.info('HTML Content:')
    logger.info(message.html)
    if (message.text) {
      logger.info('-'.repeat(60))
      logger.info('Plain Text Content:')
      logger.info(message.text)
    }
    logger.info('='.repeat(60))

    return { success: true }
  }

  isConfigured(): boolean {
    return true
  }
}
