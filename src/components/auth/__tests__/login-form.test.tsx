import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { signIn } from 'next-auth/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/base-path'
import { useBacklogStore } from '@/stores/backlog-store'
import { useBoardStore } from '@/stores/board-store'
import { LoginForm } from '../login-form'

vi.mock('next-auth/react', () => ({ signIn: vi.fn() }))
vi.mock('@/lib/base-path', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/base-path')>()),
  apiFetch: vi.fn(async () => new Response(JSON.stringify({ hasUsers: true }))),
}))

describe('LoginForm', () => {
  beforeEach(() => {
    useBoardStore.setState({ projects: { p1: [] }, _hasHydrated: true })
    useBacklogStore.setState({ backlogOrder: { p1: ['t1'] } })
  })

  it('clears project data left in this browser by the previous session', () => {
    // Every way out of a session ends here (log out, rejected session, wiped
    // database, expired cookie), so this is the one place that catches them all.
    render(<LoginForm />)

    expect(screen.getByLabelText(/username/i)).toBeInTheDocument()
    expect(useBoardStore.getState().projects).toEqual({})
    expect(useBacklogStore.getState().backlogOrder).toEqual({})
  })
})

const mockSignIn = vi.mocked(signIn) as unknown as ReturnType<typeof vi.fn>
const mockApiFetch = vi.mocked(apiFetch) as unknown as ReturnType<typeof vi.fn>

function json(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

/** What the pre-check routes answer; the setup check always says the app has users. */
function answerPreChecks(answers: { password?: unknown; code?: unknown }) {
  mockApiFetch.mockImplementation(async (url: string) => {
    if (url === '/api/auth/check-2fa') return answers.password
    if (url === '/api/auth/2fa/verify') return answers.code
    return json(200, { hasUsers: true })
  })
}

async function submitCredentials() {
  const user = userEvent.setup()
  await user.type(screen.getByLabelText('Username'), 'alice')
  await user.type(screen.getByLabelText('Password'), 'Correct-Horse-452')
  await user.click(screen.getByRole('button', { name: 'Sign in' }))
  return user
}

async function submitCode(user: ReturnType<typeof userEvent.setup>, code: string) {
  await user.type(await screen.findByLabelText('Verification Code'), code)
  await user.click(screen.getByRole('button', { name: 'Verify' }))
}

describe('LoginForm: a sign-in the server refuses', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('says "too many login attempts" when the pre-check is rate limited', async () => {
    answerPreChecks({ password: json(429, { error: 'Too many requests' }) })
    render(<LoginForm />)

    await submitCredentials()

    expect(await screen.findByText(/Too many login attempts/)).toBeInTheDocument()
    expect(mockSignIn).not.toHaveBeenCalled()
  })

  it('says "too many login attempts" when the sign-in itself is rate limited', async () => {
    answerPreChecks({ password: json(200, { requires2FA: false }) })
    mockSignIn.mockResolvedValue({ error: 'CredentialsSignin', code: 'rate_limited' })
    render(<LoginForm />)

    await submitCredentials()

    expect(await screen.findByText(/Too many login attempts/)).toBeInTheDocument()
    expect(mockSignIn).toHaveBeenCalledWith('credentials', {
      username: 'alice',
      password: 'Correct-Horse-452',
      redirect: false,
    })
  })

  it('keeps the usual message for any other sign-in failure', async () => {
    answerPreChecks({ password: json(200, { requires2FA: false }) })
    mockSignIn.mockResolvedValue({ error: 'CredentialsSignin', code: 'credentials' })
    render(<LoginForm />)

    await submitCredentials()

    expect(await screen.findByText('Invalid username or password')).toBeInTheDocument()
  })

  it('says "too many verification attempts" when the sign-in with a code is rate limited', async () => {
    answerPreChecks({
      password: json(200, { requires2FA: true }),
      code: json(200, { verified: true }),
    })
    mockSignIn.mockResolvedValue({ error: 'CredentialsSignin', code: 'rate_limited' })
    render(<LoginForm />)

    const user = await submitCredentials()
    await submitCode(user, '123456')

    expect(await screen.findByText(/Too many verification attempts/)).toBeInTheDocument()
    await waitFor(() =>
      expect(mockSignIn).toHaveBeenCalledWith('credentials', {
        username: 'alice',
        password: 'Correct-Horse-452',
        totpCode: '123456',
        isRecoveryCode: undefined,
        redirect: false,
      }),
    )
  })

  it('keeps the usual message for any other failure of a sign-in with a code', async () => {
    answerPreChecks({
      password: json(200, { requires2FA: true }),
      code: json(200, { verified: true }),
    })
    mockSignIn.mockResolvedValue({ error: 'Configuration', code: undefined })
    render(<LoginForm />)

    const user = await submitCredentials()
    await submitCode(user, '123456')

    expect(
      await screen.findByText('An unexpected error occurred during sign in'),
    ).toBeInTheDocument()
  })

  it('shows the pre-check messages for a wrong, used or rate-limited code', async () => {
    const answers = { password: json(200, { requires2FA: true }), code: undefined as unknown }
    answerPreChecks(answers)
    render(<LoginForm />)
    const user = await submitCredentials()

    answers.code = json(401, { error: 'Invalid verification code' })
    await submitCode(user, '000000')
    expect(await screen.findByText(/Invalid verification code\. Make sure/)).toBeInTheDocument()

    answers.code = json(401, { error: 'This code was already used. Please wait for a new code.' })
    await user.click(screen.getByRole('button', { name: 'Verify' }))
    expect(await screen.findByText(/This code was already used/)).toBeInTheDocument()

    answers.code = json(429, { error: 'Too many requests' })
    await user.click(screen.getByRole('button', { name: 'Verify' }))
    expect(await screen.findByText(/Too many verification attempts/)).toBeInTheDocument()
    expect(mockSignIn).not.toHaveBeenCalled()
  })
})
