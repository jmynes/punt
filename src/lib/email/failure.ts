/**
 * Why an email was not sent.
 *
 * A provider answers with one cause out of a fixed list. Only a system admin
 * is shown it (the test email), as the sentence below. What the mail server
 * said goes to the server log, without credentials, addresses or link tokens.
 */

import { logger } from '@/lib/logger'

export type EmailFailureCause =
  | 'connection_refused'
  | 'host_not_found'
  | 'auth_failed'
  | 'certificate_untrusted'
  | 'tls_failed'
  | 'timed_out'
  | 'sender_refused'
  | 'development_only'
  | 'other'

/** What the admin reads */
export const EMAIL_FAILURE_MESSAGES: Record<EmailFailureCause, string> = {
  connection_refused:
    'Connection refused: nothing accepts mail at that address. Check the host and the port.',
  host_not_found: 'Host not found: the name of the mail server does not resolve. Check the host.',
  auth_failed:
    'Authentication failed: the mail server did not accept the username and password, or the API key.',
  certificate_untrusted:
    "Certificate not trusted: the mail server's certificate is self-signed, expired, or issued for another name.",
  tls_failed:
    'No encrypted connection: the server did not answer with TLS. "Use TLS/SSL" is for port 465; switch it off for port 587 or 25.',
  timed_out:
    'Timed out: the mail server did not answer in time. Check the host, the port, and "Use TLS/SSL" (on for port 465).',
  sender_refused:
    'Sender refused: the mail server does not accept mail from the From address. Use an address or domain it allows.',
  development_only:
    'Not sent: the Console provider is for development only and sends nothing on a production server. Choose SMTP or Resend.',
  other: 'The email could not be sent. The server log has the details.',
}

const REFUSED = ['ECONNREFUSED']
const NOT_FOUND = ['ENOTFOUND', 'EAI_AGAIN', 'ENODATA', 'EDNS']
const TIMED_OUT = [
  'ETIMEDOUT',
  'ETIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]
/** Node's codes for a certificate it does not accept */
const CERTIFICATE =
  /^(DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_|CERT_|CRL_|ERR_TLS_CERT_|INVALID_CA|HOSTNAME_MISMATCH)/
const TLS = /^(ERR_SSL_|EPROTO$|ETLS$)/

/** The codes of an error and of the errors that caused it */
function errorCodes(error: unknown): string[] {
  const codes: string[] = []
  let current = error
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    const { code, originalCode, name, cause } = current as Record<string, unknown>
    // Nodemailer replaces a system error's code and keeps it as `originalCode`
    for (const value of [originalCode, code]) if (typeof value === 'string') codes.push(value)
    if (name === 'TimeoutError') codes.push('ETIMEDOUT')
    current = cause
  }
  return codes
}

/** The cause of a failed connection (SMTP or HTTPS), or `other`. */
export function connectionFailureCause(error: unknown): EmailFailureCause {
  const codes = errorCodes(error)
  const has = (list: string[]) => codes.some((code) => list.includes(code))
  if (has(REFUSED)) return 'connection_refused'
  // Before NOT_FOUND: nodemailer calls a DNS timeout EDNS too
  if (has(TIMED_OUT)) return 'timed_out'
  if (has(NOT_FOUND)) return 'host_not_found'
  if (codes.some((code) => CERTIFICATE.test(code))) return 'certificate_untrusted'
  if (codes.some((code) => TLS.test(code))) return 'tls_failed'
  return 'other'
}

/** The server's own words, fit for the log: no credentials, addresses or link tokens. */
export function redactMailText(text: string, secrets: readonly string[]): string {
  let result = text
  // The longest first: one may contain another
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret) result = result.replaceAll(secret, '[redacted]')
  }
  return result
    .replace(/token=[^\s&"'<>)]+/gi, 'token=[redacted]')
    .replace(/[^\s<>()[\]"',;:]+@[^\s<>()[\]"',;:]+/g, '[address]')
    .slice(0, 1000)
}

/** Log a failed send. `details` is what the server said; `secrets` must not appear in it. */
export function logEmailFailure(
  provider: string,
  cause: EmailFailureCause,
  details: Record<string, unknown>,
  secrets: readonly string[],
): void {
  const safe = Object.fromEntries(
    Object.entries(details).map(([key, value]) => [
      key,
      typeof value === 'string' ? redactMailText(value, secrets) : value,
    ]),
  )
  logger.error(`Failed to send email via ${provider}: ${cause}`, undefined, safe)
}
