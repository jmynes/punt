/**
 * Why the Resend API did not take a message: the real SDK against an API on
 * this machine.
 */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closedPort, type FakeSmtp, startFakeSmtp } from '@/__tests__/utils/fake-smtp'
import { ResendProvider } from '../providers/resend-provider'

vi.setConfig({ testTimeout: 60_000 })

const KEY = 're_secret_key_1'
const message = { to: 'ada@example.com', subject: 'Hi', html: '<p>hi</p>' }

let api: Server | null = null
let raw: FakeSmtp | null = null
let logged: string[]

function send(baseUrl: string) {
  vi.stubEnv('RESEND_BASE_URL', baseUrl)
  return new ResendProvider(
    {
      emailEnabled: true,
      emailProvider: 'resend',
      emailFromAddress: 'punt@example.com',
      emailFromName: 'PUNT',
      smtpHost: '',
      smtpPort: 587,
      smtpUsername: '',
      smtpSecure: true,
      emailPasswordReset: true,
      emailWelcome: false,
      emailVerification: false,
    },
    1500,
  ).send(message)
}

async function answering(status: number, body: unknown): Promise<string> {
  api = createServer((_request, response) => {
    response.writeHead(status, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(body))
  })
  await new Promise<void>((resolve) => api?.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(api.address() as AddressInfo).port}`
}

beforeEach(() => {
  logged = []
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('EMAIL_RESEND_API_KEY', KEY)
  for (const method of ['info', 'warn', 'error', 'log'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => {
      logged.push(args.join(' '))
    })
  }
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  api?.closeAllConnections()
  api?.close()
  api = null
  await raw?.close()
  raw = null
})

describe('ResendProvider names why a message was not sent', () => {
  it('reports success', async () => {
    expect(await send(await answering(200, { id: 'mail-1' }))).toEqual({ success: true })
  })

  it.each([
    [401, 'missing_api_key', 'Missing API key', 'auth_failed'],
    [403, 'invalid_api_key', `API key ${KEY} is invalid`, 'auth_failed'],
    [401, 'restricted_api_key', 'This API key is restricted', 'auth_failed'],
    [403, 'validation_error', 'The example.com domain is not verified.', 'sender_refused'],
    [422, 'invalid_from_address', 'Invalid `from` field', 'sender_refused'],
    [422, 'validation_error', 'Invalid `to` field: ada@example.com', 'other'],
    [500, 'internal_server_error', 'An unexpected error occurred', 'other'],
  ])('%i %s (%s) is %s', async (statusCode, name, text, cause) => {
    const url = await answering(statusCode, { statusCode, name, message: text })
    expect(await send(url)).toEqual({ success: false, error: cause })
    expect(logged.join('\n')).toContain(name)
    expect(logged.join('\n')).not.toContain(KEY)
    expect(logged.join('\n')).not.toContain('ada@example.com')
  })

  // The SDK answers every network failure with the same words
  it('connection refused', async () => {
    const url = `http://127.0.0.1:${await closedPort()}`
    expect(await send(url)).toEqual({ success: false, error: 'connection_refused' })
  })

  it('host not found', async () => {
    expect(await send('http://api.invalid')).toEqual({ success: false, error: 'host_not_found' })
  })

  it('certificate not trusted', async () => {
    raw = await startFakeSmtp({ selfSigned: true })
    const url = `https://localhost:${raw.port}`
    expect(await send(url)).toEqual({ success: false, error: 'certificate_untrusted' })
  })

  it('an API that never answers', async () => {
    raw = await startFakeSmtp({ silent: true })
    expect(await send(`http://127.0.0.1:${raw.port}`)).toEqual({
      success: false,
      error: 'timed_out',
    })
  })
})
