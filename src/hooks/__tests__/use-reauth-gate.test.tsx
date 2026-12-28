/**
 * The admin Users page end to end, minus the page itself: bulk changes, undo
 * and redo through `useReauthGate`, against a stand-in for the server that
 * behaves as the real one does (see reauth-grant.db.test.ts): it accepts a
 * change only while a confirmation is fresh, and otherwise answers
 * `reauthRequired`.
 *
 * One confirmation must cover everything that follows until it expires, and
 * after that the next action must ask again instead of failing.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { patchAdminUsers } from '@/lib/admin-user-requests'
import { apiFetch } from '@/lib/base-path'
import { showToast } from '@/lib/toast'
import { type UserSnapshot, useAdminUndoStore } from '@/stores/admin-undo-store'
import { useAdminUserUndo } from '../use-admin-user-undo'
import { type ReauthPrompt, useReauthGate } from '../use-reauth-gate'

vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/toast', () => ({
  showToast: { success: vi.fn(), error: vi.fn() },
}))

const mockApiFetch = vi.mocked(apiFetch)

const PASSWORD = 'Correct-Horse-456'
const TAB_ID = 'tab-1'

const user = (username: string): UserSnapshot => ({
  id: `id-${username}`,
  username,
  name: username,
  email: `${username}@example.com`,
  isSystemAdmin: false,
  isActive: true,
})
const USERS = [user('ada'), user('bob'), user('cyd')]

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

/** The server, as far as these requests can tell. */
const server = {
  /** Whether a confirmation is fresh (the grant cookie is valid) */
  confirmed: false,
  /** Whether the account has two-factor authentication */
  twoFactor: false,
  users: new Map<string, { isActive: boolean; isSystemAdmin: boolean }>(),
  requests: [] as Array<{ method: string; path: string; body: Record<string, unknown> }>,
}

function patches() {
  return server.requests.filter((request) => request.method === 'PATCH')
}

function confirmations() {
  return server.requests.filter((request) => request.path === '/api/me/reauth')
}

function installServer() {
  server.confirmed = false
  server.twoFactor = false
  server.requests = []
  server.users = new Map(USERS.map((u) => [u.username, { isActive: true, isSystemAdmin: false }]))

  mockApiFetch.mockImplementation(async (input, init) => {
    const path = String(input)
    const body = JSON.parse((init?.body as string) ?? '{}')
    server.requests.push({ method: init?.method ?? 'GET', path, body })

    if (path === '/api/me/reauth') {
      if (body.password !== PASSWORD) return json(401, { error: 'Invalid password' })
      if (server.twoFactor && body.totpCode !== '123456') {
        return json(401, { error: '2FA code required', requires2fa: true })
      }
      server.confirmed = true
      return json(200, { success: true, purpose: body.purpose })
    }

    const row = server.users.get(path.split('/').pop() as string)
    if (!row) return json(404, { error: 'User not found' })
    // The real server ignores everything in the body but credentials
    if (!server.confirmed) {
      return json(400, {
        error: 'Password is required to confirm this action',
        reauthRequired: true,
      })
    }
    if ('isActive' in body) row.isActive = body.isActive
    if ('isSystemAdmin' in body) row.isSystemAdmin = body.isSystemAdmin
    return json(200, {})
  })
}

const active = () => USERS.map((u) => server.users.get(u.username)?.isActive)

const PROMPT: ReauthPrompt = {
  title: 'Confirm Disable Users',
  description: 'Enter your password to disable 3 users.',
  actionLabel: 'Disable Users',
  actionVariant: 'destructive',
}
const UNDO_PROMPT: ReauthPrompt = {
  title: 'Confirm Undo',
  description: 'Enter your password to undo this change.',
  actionLabel: 'Undo',
}

/** The gate and the undo hook together, as the Users page uses them. */
function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return renderHook(
    () => ({ gate: useReauthGate('admin-users'), undo: useAdminUserUndo(TAB_ID) }),
    { wrapper },
  )
}

type Page = ReturnType<typeof renderPage>['result']

/** A bulk "disable" (or "enable") of all three users, the way the page sends it. */
function bulkSetActive(isActive: boolean) {
  return async () => {
    const { results, reauthRequired } = await patchAdminUsers(USERS, { isActive }, TAB_ID)
    if (reauthRequired) return true
    const changed = results.flatMap((result) => (result.ok ? [result.user] : []))
    if (isActive) useAdminUndoStore.getState().pushUserEnable(changed)
    else useAdminUndoStore.getState().pushUserDisable(changed)
    return false
  }
}

const runBulk = (page: Page, isActive: boolean) =>
  act(() => page.current.gate.run(bulkSetActive(isActive), PROMPT))
const pressUndo = (page: Page) =>
  act(() => page.current.gate.run(page.current.undo.handleUndo, UNDO_PROMPT))
const pressRedo = (page: Page) =>
  act(() => page.current.gate.run(page.current.undo.handleRedo, UNDO_PROMPT))
const submitDialog = (page: Page, password = PASSWORD, totpCode?: string) =>
  act(() => page.current.gate.confirm(password, totpCode))

beforeEach(() => {
  vi.clearAllMocks()
  useAdminUndoStore.getState().clear()
  installServer()
})

describe('a bulk action', () => {
  it('asks for the password when there is no fresh confirmation, and changes nothing yet', async () => {
    const { result } = renderPage()

    await runBulk(result, false)

    expect(result.current.gate.open).toBe(true)
    expect(result.current.gate.prompt).toEqual(PROMPT)
    expect(active()).toEqual([true, true, true])
    expect(showToast.error).not.toHaveBeenCalled()
  })

  it('confirms once, then sends the whole batch again', async () => {
    const { result } = renderPage()
    await runBulk(result, false)

    await submitDialog(result)

    expect(result.current.gate.open).toBe(false)
    expect(active()).toEqual([false, false, false])
    expect(confirmations()).toEqual([
      {
        method: 'POST',
        path: '/api/me/reauth',
        body: { purpose: 'admin-users', password: PASSWORD },
      },
    ])
  })

  it('never puts the password, or a way round it, in the requests that change users', async () => {
    const { result } = renderPage()
    await runBulk(result, false)
    await submitDialog(result)

    expect(patches()).toHaveLength(6)
    for (const { body } of patches()) {
      expect(body).toEqual({ isActive: false })
    }
  })

  it('goes straight through while the confirmation is fresh', async () => {
    server.confirmed = true
    const { result } = renderPage()

    await runBulk(result, false)

    expect(result.current.gate.open).toBe(false)
    expect(active()).toEqual([false, false, false])
    expect(confirmations()).toHaveLength(0)
  })

  it('passes a second factor along with the password', async () => {
    server.twoFactor = true
    const { result } = renderPage()
    await runBulk(result, false)

    await submitDialog(result, PASSWORD, '123456')

    expect(confirmations()[0].body).toEqual({
      purpose: 'admin-users',
      password: PASSWORD,
      totpCode: '123456',
    })
    expect(active()).toEqual([false, false, false])
  })
})

describe('a wrong password', () => {
  it('is reported to the dialog, which stays open, and nothing is sent again', async () => {
    const { result } = renderPage()
    await runBulk(result, false)

    let error: unknown
    await act(async () => {
      error = await result.current.gate.confirm('not-the-password').catch((e) => e)
    })

    expect(error).toEqual(new Error('Invalid password'))
    expect(result.current.gate.open).toBe(true)
    expect(patches()).toHaveLength(3)
    expect(active()).toEqual([true, true, true])
  })

  it('can be corrected in the same dialog', async () => {
    const { result } = renderPage()
    await runBulk(result, false)
    await act(async () => {
      await result.current.gate.confirm('not-the-password').catch(() => undefined)
    })

    await submitDialog(result)

    expect(result.current.gate.open).toBe(false)
    expect(active()).toEqual([false, false, false])
  })
})

describe('cancelling', () => {
  it('closes the dialog and changes nothing', async () => {
    const { result } = renderPage()
    await runBulk(result, false)

    act(() => result.current.gate.cancel())

    expect(result.current.gate.open).toBe(false)
    expect(active()).toEqual([true, true, true])
    expect(confirmations()).toHaveLength(0)
    // The text stays for the dialog's closing animation
    expect(result.current.gate.prompt).toEqual(PROMPT)
  })

  it('makes a later submit a no-op', async () => {
    const { result } = renderPage()
    await runBulk(result, false)
    act(() => result.current.gate.cancel())

    await submitDialog(result)

    expect(confirmations()).toHaveLength(0)
    expect(active()).toEqual([true, true, true])
  })
})

describe('one confirmation, then a bulk action, its undo and its redo', () => {
  it('asks once and never again while the confirmation is fresh', async () => {
    const { result } = renderPage()

    await runBulk(result, false)
    await submitDialog(result)
    expect(active()).toEqual([false, false, false])

    await pressUndo(result)
    expect(result.current.gate.open).toBe(false)
    expect(active()).toEqual([true, true, true])

    await pressRedo(result)
    expect(result.current.gate.open).toBe(false)
    expect(active()).toEqual([false, false, false])

    await pressUndo(result)
    await runBulk(result, false)
    expect(result.current.gate.open).toBe(false)
    expect(active()).toEqual([false, false, false])

    expect(confirmations()).toHaveLength(1)
    expect(showToast.error).not.toHaveBeenCalled()
  })
})

describe('after the confirmation has expired', () => {
  async function disabledThenExpired() {
    const page = renderPage()
    await runBulk(page.result, false)
    await submitDialog(page.result)
    server.confirmed = false
    vi.mocked(showToast.success).mockClear()
    return page
  }

  it('Ctrl+Z asks again instead of failing, and keeps the undo entry', async () => {
    const { result } = await disabledThenExpired()
    const entry = useAdminUndoStore.getState().undoStack[0]

    await pressUndo(result)

    expect(result.current.gate.open).toBe(true)
    expect(result.current.gate.prompt).toEqual(UNDO_PROMPT)
    expect(showToast.error).not.toHaveBeenCalled()
    expect(showToast.success).not.toHaveBeenCalled()
    expect(active()).toEqual([false, false, false])
    expect(useAdminUndoStore.getState().undoStack).toEqual([entry])
    expect(useAdminUndoStore.getState().redoStack).toHaveLength(0)
  })

  it('the undo then applies once the password is confirmed', async () => {
    const { result } = await disabledThenExpired()
    await pressUndo(result)

    await submitDialog(result)

    expect(result.current.gate.open).toBe(false)
    expect(active()).toEqual([true, true, true])
    expect(showToast.success).toHaveBeenCalledWith('Re-enabled 3 users (Ctrl+Y to redo)')
    expect(useAdminUndoStore.getState().undoStack).toHaveLength(0)
    expect(useAdminUndoStore.getState().redoStack).toHaveLength(1)
    expect(confirmations()).toHaveLength(2)
  })

  it('Ctrl+Y asks again as well, and the redo then applies', async () => {
    const { result } = await disabledThenExpired()
    server.confirmed = true
    await pressUndo(result)
    server.confirmed = false

    await pressRedo(result)
    expect(result.current.gate.open).toBe(true)
    expect(active()).toEqual([true, true, true])
    expect(useAdminUndoStore.getState().redoStack).toHaveLength(1)

    await submitDialog(result)
    expect(active()).toEqual([false, false, false])
    expect(useAdminUndoStore.getState().redoStack).toHaveLength(0)
    expect(useAdminUndoStore.getState().undoStack).toHaveLength(1)
  })

  it('cancelling the question leaves the undo entry for later', async () => {
    const { result } = await disabledThenExpired()
    await pressUndo(result)

    act(() => result.current.gate.cancel())

    expect(active()).toEqual([false, false, false])
    expect(useAdminUndoStore.getState().undoStack).toHaveLength(1)
  })
})

describe('a confirmation the server then does not honour', () => {
  it('is reported once and does not ask in a loop', async () => {
    const { result } = renderPage()
    await runBulk(result, false)
    // The confirmation is accepted but the cookie never comes back with the requests
    mockApiFetch.mockImplementation(async (input) =>
      String(input) === '/api/me/reauth'
        ? json(200, { success: true })
        : json(400, { error: 'Password is required to confirm this action', reauthRequired: true }),
    )

    await submitDialog(result)

    expect(result.current.gate.open).toBe(false)
    expect(showToast.error).toHaveBeenCalledWith(
      'Your confirmation was not accepted. Please try again.',
    )
  })
})
