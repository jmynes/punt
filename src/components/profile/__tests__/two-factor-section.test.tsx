/**
 * Profile > Security: switching two-factor authentication on asks for the
 * password (PUNT-465), and switching it off or regenerating recovery codes
 * says when the code is a recovery code (PUNT-469).
 *
 * The server decides when the password is needed (`reauthRequired`); the page
 * asks for it then, has it confirmed once for the purpose `2fa-setup`, and
 * repeats the request. The password never travels with the 2FA requests.
 */

import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/base-path'
import { showToast } from '@/lib/toast'
import { TwoFactorSection } from '../two-factor-section'

vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/toast', () => ({
  showToast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: () => 'tab-1' }))

const mockApiFetch = vi.mocked(apiFetch)
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const REAUTH_REQUIRED = () =>
  json({ error: 'Password is required to confirm this action', reauthRequired: true }, 400)

interface Sent {
  method: string
  path: string
  body: Record<string, unknown> | undefined
}
let sent: Sent[]

/** Answer each request by "METHOD path"; requests are recorded in `sent`. */
function server(routes: Record<string, (body: Sent['body'], nth: number) => Response>) {
  const counts: Record<string, number> = {}
  mockApiFetch.mockImplementation(async (input, init) => {
    const method = init?.method ?? 'GET'
    const path = String(input)
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    sent.push({ method, path, body })
    const key = `${method} ${path}`
    counts[key] = (counts[key] ?? 0) + 1
    const route = routes[key]
    if (!route) throw new Error(`unexpected request: ${key}`)
    return route(body, counts[key])
  })
}

const requests = (path: string) => sent.filter((request) => request.path === path)

beforeEach(() => {
  vi.clearAllMocks()
  sent = []
})

describe('enabling two-factor authentication', () => {
  /** A server that wants the password confirmed before either step. */
  function serverThatAsks(options: { confirmed?: () => boolean; reauth?: () => Response } = {}) {
    let confirmed = false
    server({
      'GET /api/me/2fa/status': () => json({ enabled: false, recoveryCodesRemaining: 0 }),
      'POST /api/me/reauth': () => {
        const answer = options.reauth?.() ?? json({ success: true })
        if (answer.ok) confirmed = true
        return answer
      },
      'POST /api/me/2fa/setup': () =>
        confirmed
          ? json({ qrCodeUrl: 'data:image/png;base64,AAAA', manualEntryKey: 'ABCD EFGH' })
          : REAUTH_REQUIRED(),
      'POST /api/me/2fa/verify': () =>
        (options.confirmed?.() ?? confirmed)
          ? json({ recoveryCodes: ['AAAAA-11111', 'BBBBB-22222'] })
          : REAUTH_REQUIRED(),
    })
  }

  it('asks for the password before the secret is shown, and shows it once confirmed', async () => {
    serverThatAsks()
    const user = userEvent.setup()
    render(<TwoFactorSection isDemo={false} />)

    await user.click(await screen.findByRole('button', { name: /Enable Two-Factor/ }))

    // Refused: no QR code, a password prompt instead, and no error toast
    expect(await screen.findByText('Confirm Your Password')).toBeInTheDocument()
    expect(screen.queryByAltText('2FA QR Code')).not.toBeInTheDocument()
    expect(showToast.error).not.toHaveBeenCalled()

    await user.type(await screen.findByLabelText('Password'), 'my-password')
    await user.click(screen.getByRole('button', { name: 'Continue' }))

    expect(await screen.findByAltText('2FA QR Code')).toBeInTheDocument()
    // The password went to the confirmation, for this purpose, and nowhere else
    expect(requests('/api/me/reauth').map((request) => request.body)).toEqual([
      { purpose: '2fa-setup', password: 'my-password' },
    ])
    expect(requests('/api/me/2fa/setup').map((request) => request.body)).toEqual([
      undefined,
      undefined,
    ])
  })

  it('shows no secret and keeps asking when the password is wrong', async () => {
    serverThatAsks({ reauth: () => json({ error: 'Invalid password' }, 401) })
    const user = userEvent.setup()
    render(<TwoFactorSection isDemo={false} />)

    await user.click(await screen.findByRole('button', { name: /Enable Two-Factor/ }))
    await user.type(await screen.findByLabelText('Password'), 'wrong')
    await user.click(screen.getByRole('button', { name: 'Continue' }))

    expect(await screen.findByText('Invalid password')).toBeInTheDocument()
    expect(screen.getByText('Confirm Your Password')).toBeInTheDocument()
    expect(screen.queryByAltText('2FA QR Code')).not.toBeInTheDocument()
    // Not tried again without a confirmation
    expect(requests('/api/me/2fa/setup')).toHaveLength(1)
  })

  it('needs no second prompt for the code while the confirmation is valid', async () => {
    serverThatAsks()
    const user = userEvent.setup()
    render(<TwoFactorSection isDemo={false} />)
    await user.click(await screen.findByRole('button', { name: /Enable Two-Factor/ }))
    await user.type(await screen.findByLabelText('Password'), 'my-password')
    await user.click(screen.getByRole('button', { name: 'Continue' }))

    await user.type(await screen.findByLabelText(/6-digit code/), '123456')
    await user.click(screen.getByRole('button', { name: 'Verify & Enable' }))

    expect(await screen.findByText('AAAAA-11111')).toBeInTheDocument()
    expect(requests('/api/me/2fa/verify').map((request) => request.body)).toEqual([
      { code: '123456' },
    ])
    expect(requests('/api/me/reauth')).toHaveLength(1)
  })

  it('asks again when the confirmation ran out before the code was entered', async () => {
    let verifyAccepted = false
    serverThatAsks({ confirmed: () => verifyAccepted })
    const user = userEvent.setup()
    render(<TwoFactorSection isDemo={false} />)
    await user.click(await screen.findByRole('button', { name: /Enable Two-Factor/ }))
    await user.type(await screen.findByLabelText('Password'), 'my-password')
    await user.click(screen.getByRole('button', { name: 'Continue' }))

    await user.type(await screen.findByLabelText(/6-digit code/), '123456')
    await user.click(screen.getByRole('button', { name: 'Verify & Enable' }))

    // Refused for want of a confirmation: asked again, nothing reported as an error
    expect(await screen.findByText(/Your confirmation has expired/)).toBeInTheDocument()
    expect(showToast.error).not.toHaveBeenCalled()
    verifyAccepted = true
    await user.type(await screen.findByLabelText('Password'), 'my-password')
    await user.click(screen.getByRole('button', { name: 'Enable 2FA' }))

    // The same code is sent again once the password is confirmed
    expect(await screen.findByText('AAAAA-11111')).toBeInTheDocument()
    expect(requests('/api/me/2fa/verify').map((request) => request.body)).toEqual([
      { code: '123456' },
      { code: '123456' },
    ])
    expect(requests('/api/me/reauth')).toHaveLength(2)
  })

  it('reports any other refusal as an error, without asking for the password', async () => {
    server({
      'GET /api/me/2fa/status': () => json({ enabled: false, recoveryCodesRemaining: 0 }),
      'POST /api/me/2fa/setup': () => json({ error: 'Too many requests' }, 429),
    })
    const user = userEvent.setup()
    render(<TwoFactorSection isDemo={false} />)

    await user.click(await screen.findByRole('button', { name: /Enable Two-Factor/ }))

    await waitFor(() => expect(showToast.error).toHaveBeenCalledWith('Too many requests'))
    expect(screen.queryByText('Confirm Your Password')).not.toBeInTheDocument()
  })
})

describe('disabling two-factor authentication', () => {
  it.each([
    ['an authenticator code', false, '123456', { totpCode: '123456' }],
    ['a recovery code', true, 'ABCDE-12345', { totpCode: 'ABCDE-12345', isRecoveryCode: true }],
  ])('sends the password with %s', async (_, recovery, code, expected) => {
    server({
      'GET /api/me/2fa/status': () => json({ enabled: true, recoveryCodesRemaining: 8 }),
      'POST /api/me/2fa/disable': () => json({ success: true }),
    })
    const user = userEvent.setup()
    render(<TwoFactorSection isDemo={false} />)

    await user.click(await screen.findByRole('button', { name: /Disable 2FA/ }))
    await user.type(await screen.findByLabelText('Password'), 'my-password')
    if (recovery) await user.click(screen.getByRole('button', { name: 'Use a recovery code' }))
    await user.type(screen.getByLabelText(recovery ? 'Recovery Code' : '2FA Code'), code)
    await user.click(screen.getByRole('button', { name: 'Disable 2FA' }))

    await waitFor(() => expect(requests('/api/me/2fa/disable')).toHaveLength(1))
    expect(requests('/api/me/2fa/disable')[0].body).toEqual({
      password: 'my-password',
      ...expected,
    })
  })
})
