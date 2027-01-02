import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EmailSettingsForm } from '../email-settings-form'

const sendTest = vi.hoisted(() => ({
  mutate: vi.fn(),
  isPending: false,
  isError: false,
  error: null as Error | null,
}))

vi.mock('@/hooks/queries/use-system-settings', () => {
  const data = {
    emailEnabled: true,
    emailProvider: 'smtp',
    emailFromAddress: 'punt@example.com',
    emailFromName: 'PUNT',
    smtpHost: 'mail.example.com',
    smtpPort: 587,
    smtpUsername: '',
    smtpSecure: false,
    emailPasswordReset: true,
    emailWelcome: false,
    emailVerification: false,
  }
  return {
    useSystemSettings: () => ({ data, isLoading: false, error: null }),
    useUpdateSystemSettings: () => ({ mutate: vi.fn(), isPending: false }),
    useSendTestEmail: () => sendTest,
  }
})

beforeEach(() => Object.assign(sendTest, { isError: false, error: null }))

describe('EmailSettingsForm', () => {
  it('shows why the test email failed, and keeps showing it', () => {
    Object.assign(sendTest, { isError: true, error: new Error('Connection refused: check it') })
    render(<EmailSettingsForm />)
    expect(screen.getByRole('alert')).toHaveTextContent('Connection refused: check it')
  })

  it('shows no error before a test was sent', () => {
    render(<EmailSettingsForm />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('offers no switch for invitation emails, which nothing sends', () => {
    render(<EmailSettingsForm />)
    expect(screen.getByLabelText('Password Reset')).toBeInTheDocument()
    expect(screen.queryByText(/invitation/i)).not.toBeInTheDocument()
  })
})
