/**
 * Email settings helper for fetching email configuration from database.
 */

import { getPublicUrl } from '@/lib/public-url'
import { getOrCreateSystemSettingsRow } from '@/lib/system-settings'
import type { EmailProviderType, EmailSettings } from './types'

// Default email settings
const DEFAULT_EMAIL_SETTINGS: EmailSettings = {
  emailEnabled: false,
  emailProvider: 'none',
  emailFromAddress: '',
  emailFromName: 'PUNT',
  smtpHost: '',
  smtpPort: 587,
  smtpUsername: '',
  smtpSecure: true,
  emailPasswordReset: true,
  emailVerification: false,
}

/**
 * Validate that a string is a valid email provider type
 */
function isValidProvider(provider: string): provider is EmailProviderType {
  return ['none', 'smtp', 'resend', 'console'].includes(provider)
}

/**
 * Fetch email settings from database.
 * Returns parsed settings with defaults for missing values.
 */
export async function getEmailSettings(): Promise<EmailSettings> {
  const settings = await getOrCreateSystemSettingsRow()

  const provider = isValidProvider(settings.emailProvider)
    ? settings.emailProvider
    : DEFAULT_EMAIL_SETTINGS.emailProvider

  return {
    emailEnabled: settings.emailEnabled,
    emailProvider: provider,
    emailFromAddress: settings.emailFromAddress || DEFAULT_EMAIL_SETTINGS.emailFromAddress,
    emailFromName: settings.emailFromName || DEFAULT_EMAIL_SETTINGS.emailFromName,
    smtpHost: settings.smtpHost || DEFAULT_EMAIL_SETTINGS.smtpHost,
    smtpPort: settings.smtpPort,
    smtpUsername: settings.smtpUsername || DEFAULT_EMAIL_SETTINGS.smtpUsername,
    smtpSecure: settings.smtpSecure,
    emailPasswordReset: settings.emailPasswordReset,
    emailVerification: settings.emailVerification,
  }
}

/**
 * True when the settings name a way to send mail. The console provider is one
 * in development only: in production it sends nothing, so nothing may wait for
 * a mail from it (a verification link, a password reset).
 */
function canSendEmail({ emailEnabled, emailProvider }: EmailSettings): boolean {
  if (!emailEnabled || emailProvider === 'none') return false
  return emailProvider !== 'console' || process.env.NODE_ENV !== 'production'
}

/**
 * Check if email is configured and enabled
 */
export async function isEmailEnabled(): Promise<boolean> {
  return canSendEmail(await getEmailSettings())
}

/**
 * Check if a specific email feature is enabled
 */
export async function isEmailFeatureEnabled(
  feature: 'passwordReset' | 'verification',
): Promise<boolean> {
  const settings = await getEmailSettings()

  if (!canSendEmail(settings)) {
    return false
  }

  switch (feature) {
    case 'passwordReset':
      return settings.emailPasswordReset
    case 'verification':
      return settings.emailVerification
    default:
      return false
  }
}

/**
 * Get the application URL from environment, including basePath if configured
 */
export function getAppUrl(): string {
  return getPublicUrl()
}

/**
 * Get the application name from environment or default
 */
export function getAppName(): string {
  return process.env.NEXT_PUBLIC_APP_NAME || 'PUNT'
}
