import type { EmailMessage, EmailProvider, ProviderResult } from '../types'

/**
 * No-op email provider - silently discards emails
 * Used when email is not configured
 */
export class NoopProvider implements EmailProvider {
  readonly name = 'noop'

  async send(_message: EmailMessage): Promise<ProviderResult> {
    // Silently discard - email not configured
    return { success: false, error: 'other' }
  }

  isConfigured(): boolean {
    return false
  }
}
