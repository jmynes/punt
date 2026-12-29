/**
 * The Add Members dialog in its two modes. Which one applies is the server's
 * decision (GET available-users):
 *
 *   - `exact`: no list of users. The person is named by exact username or
 *     email address, and the server's answer to a wrong name is shown as is.
 *   - `browse`: a list to pick from, with email addresses only when the
 *     server sent them (it does that for system admins only).
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/base-path'
import { useAdminUndoStore } from '@/stores/admin-undo-store'
import { AddMemberDialog } from '../add-member-dialog'

vi.mock('@/lib/base-path', () => ({
  apiFetch: vi.fn(),
  withBasePath: (path: string) => path,
  assetUrl: (path: string) => path,
}))
vi.mock('@/lib/toast', () => ({
  showToast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: () => 'tab-1' }))
vi.mock('@/hooks/use-current-user', () => ({
  useCurrentUser: () => ({ id: 'viewer', username: 'viewer', name: 'Viewer' }),
}))

// The user picker (cmdk) measures and scrolls its list; jsdom does neither
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
)
Element.prototype.scrollIntoView = vi.fn()

const mockApiFetch = vi.mocked(apiFetch)
const PROJECT = 'PUNT'

const roles = [
  { id: 'role-owner', name: 'Owner', color: '#f59e0b', position: 0, permissions: [] },
  { id: 'role-member', name: 'Member', color: '#6b7280', position: 2, permissions: [] },
]

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

/** What GET available-users answers, and what POST members answers. */
let available: { mode: 'browse' | 'exact'; users: unknown[] }
let addAnswer: () => Response

function posts() {
  return mockApiFetch.mock.calls
    .filter(([, init]) => init?.method === 'POST')
    .map(([url, init]) => ({ url: String(url), body: JSON.parse(String(init?.body)) }))
}

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

async function openDialog() {
  render(<AddMemberDialog projectId={PROJECT} />, { wrapper })
  await userEvent.click(screen.getByRole('button', { name: /add member/i }))
  await screen.findByRole('dialog')
}

beforeEach(() => {
  vi.clearAllMocks()
  useAdminUndoStore.setState({ undoStack: [], redoStack: [] })
  available = { mode: 'exact', users: [] }
  addAnswer = () =>
    json({ id: 'membership-1', userId: 'user-ada', user: { id: 'user-ada', name: 'Ada L' } })
  mockApiFetch.mockImplementation(async (input, init) => {
    const url = String(input)
    if (init?.method === 'POST') return addAnswer()
    if (url.includes('/available-users')) return json(available)
    if (url.endsWith('/roles')) return json(roles)
    // The person adding members is the project's Owner
    if (url.endsWith('/my-permissions')) {
      return json({ permissions: [], role: roles[0], overrides: [], isSystemAdmin: false })
    }
    return json({})
  })
})

describe('when users cannot be browsed (a project owner, while anyone can register)', () => {
  it('asks for an exact username or email address and offers no list', async () => {
    await openDialog()

    expect(await screen.findByLabelText('Username or email address')).toBeInTheDocument()
    expect(screen.getByText(/has to match exactly/i)).toBeInTheDocument()
    expect(screen.queryByText('Search for users to add...')).not.toBeInTheDocument()
    expect(screen.queryByText(/add all/i)).not.toBeInTheDocument()
  })

  it('never sends what is being typed to the user search', async () => {
    await openDialog()

    await userEvent.type(await screen.findByLabelText('Username or email address'), 'ada')

    const searches = mockApiFetch.mock.calls
      .map(([url]) => String(url))
      .filter((url) => url.includes('/available-users'))
    expect(searches).toEqual([`/api/projects/${PROJECT}/available-users`])
  })

  it('adds the named person with the default role, and can be undone', async () => {
    await openDialog()
    const field = await screen.findByLabelText('Username or email address')
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Role' })).toHaveTextContent('Member'),
    )

    await userEvent.type(field, '  Ada@Example.com ')
    await userEvent.click(screen.getByRole('button', { name: 'Add Member' }))

    await waitFor(() =>
      expect(posts()).toEqual([
        {
          url: `/api/projects/${PROJECT}/members`,
          body: { identifier: 'Ada@Example.com', roleId: 'role-member' },
        },
      ]),
    )
    // The name comes from the server; the field is ready for the next person
    expect(await screen.findByText('Added: Ada L')).toBeInTheDocument()
    expect(field).toHaveValue('')
    expect(useAdminUndoStore.getState().undoStack).toHaveLength(1)
    expect(useAdminUndoStore.getState().undoStack[0]).toMatchObject({
      members: [{ membershipId: 'membership-1', userId: 'user-ada', userName: 'Ada L' }],
    })
  })

  it("shows the server's answer when nobody is added, and keeps what was typed", async () => {
    addAnswer = () => json({ error: 'No user found. Enter the exact username.' }, 404)
    await openDialog()
    const field = await screen.findByLabelText('Username or email address')

    await userEvent.type(field, 'nobody')
    await userEvent.click(screen.getByRole('button', { name: 'Add Member' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'No user found. Enter the exact username.',
    )
    expect(field).toHaveValue('nobody')
    expect(useAdminUndoStore.getState().undoStack).toHaveLength(0)
  })

  it('shows the rate limit message the same way', async () => {
    addAnswer = () => json({ error: 'Too many requests. Please try again in 14 minutes.' }, 429)
    await openDialog()

    await userEvent.type(await screen.findByLabelText('Username or email address'), 'ada')
    await userEvent.click(screen.getByRole('button', { name: 'Add Member' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Too many requests')
  })

  it('does not submit an empty name', async () => {
    await openDialog()
    await screen.findByLabelText('Username or email address')

    expect(screen.getByRole('button', { name: 'Add Member' })).toBeDisabled()
  })
})

describe('when users can be browsed', () => {
  const pick = async (name: string) => {
    await userEvent.click(await screen.findByText('Search for users to add...'))
    await userEvent.click(await screen.findByText(name))
  }

  it('lists users by name and username when the server sent no email addresses', async () => {
    available = {
      mode: 'browse',
      users: [{ id: 'user-ada', username: 'ada', name: 'Ada L', avatar: null, avatarColor: null }],
    }
    await openDialog()

    await userEvent.click(await screen.findByText('Search for users to add...'))

    expect(await screen.findByText('Ada L')).toBeInTheDocument()
    expect(screen.getByText('@ada')).toBeInTheDocument()
    expect(screen.queryByLabelText('Username or email address')).not.toBeInTheDocument()
  })

  it('shows the email address when the server sent one (system admins)', async () => {
    available = {
      mode: 'browse',
      users: [
        {
          id: 'user-ada',
          username: 'ada',
          name: 'Ada L',
          email: 'ada@example.com',
          avatar: null,
          avatarColor: null,
        },
      ],
    }
    await openDialog()

    await userEvent.click(await screen.findByText('Search for users to add...'))

    expect(await screen.findByText('ada@example.com')).toBeInTheDocument()
  })

  it('adds a picked user by id', async () => {
    available = {
      mode: 'browse',
      users: [{ id: 'user-ada', username: 'ada', name: 'Ada L', avatar: null, avatarColor: null }],
    }
    await openDialog()

    await pick('Ada L')
    await userEvent.click(screen.getByRole('button', { name: /add 1 member/i }))

    await waitFor(() =>
      expect(posts()).toEqual([
        {
          url: `/api/projects/${PROJECT}/members`,
          body: { userId: 'user-ada', roleId: 'role-member' },
        },
      ]),
    )
  })
})
