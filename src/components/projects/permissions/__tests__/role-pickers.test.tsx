/**
 * The role pickers offer only what the server accepts: a role can be handed
 * out only by someone whose own role ranks above it (a system admin may hand
 * out any). The same goes for whose role can be changed at all.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/base-path'
import { AddMemberDialog } from '../add-member-dialog'
import { MembersTab } from '../members-tab'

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
  useIsSystemAdmin: () => ({ isSystemAdmin: false, isLoading: false }),
  useIsAuthenticated: () => ({ isAuthenticated: true, isLoading: false }),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/projects/ONE/settings',
}))

// Radix Select and cmdk need these; jsdom has none of them
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
)
Element.prototype.scrollIntoView = vi.fn()
Element.prototype.hasPointerCapture = vi.fn(() => false)
Element.prototype.setPointerCapture = vi.fn()
Element.prototype.releasePointerCapture = vi.fn()

const mockApiFetch = vi.mocked(apiFetch)
const PROJECT = 'ONE'

const role = (name: string, position: number) => ({
  id: `role-${name.toLowerCase()}`,
  name,
  color: '#6b7280',
  description: null,
  isDefault: name !== 'Lead',
  position,
  permissions: [],
})
const ROLES = [role('Owner', 0), role('Admin', 1), role('Lead', 2), role('Member', 3)]
const roleNamed = (name: string) => ROLES.find((r) => r.name === name) as (typeof ROLES)[number]

const member = (name: string, roleName: string, userId = `user-${name.toLowerCase()}`) => ({
  id: `m-${name.toLowerCase()}`,
  userId,
  projectId: PROJECT,
  roleId: roleNamed(roleName).id,
  overrides: null,
  user: { id: userId, username: name.toLowerCase(), name, avatar: null },
  role: roleNamed(roleName),
})

/** Who is looking: their role in the project, and whether they are a system admin. */
let viewer: { role: string; isSystemAdmin: boolean }

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })

beforeEach(() => {
  vi.clearAllMocks()
  viewer = { role: 'Admin', isSystemAdmin: false }
  mockApiFetch.mockImplementation(async (input) => {
    const url = String(input).split('?')[0]
    if (url.endsWith('/available-users')) return json({ mode: 'exact', users: [] })
    if (url.endsWith('/roles')) return json(ROLES)
    if (url.endsWith('/members')) {
      return json([
        member('Olga', 'Owner'),
        member('Viewer', viewer.role, 'viewer'),
        member('Anna', 'Admin'),
        member('Lars', 'Lead'),
        member('Mia', 'Member'),
      ])
    }
    if (url.endsWith('/my-permissions')) {
      return json({
        permissions: ['members.manage'],
        role: roleNamed(viewer.role),
        overrides: [],
        isSystemAdmin: viewer.isSystemAdmin,
      })
    }
    return json([])
  })
})

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

/** Open a role picker and read the roles it offers. */
async function offeredBy(picker: HTMLElement): Promise<string[]> {
  await userEvent.click(picker)
  const options = await screen.findAllByRole('option')
  const names = options.map((option) => option.textContent ?? '')
  await userEvent.keyboard('{Escape}')
  return names
}

describe('the role picker of the Add Member dialog', () => {
  const openDialog = async () => {
    render(<AddMemberDialog projectId={PROJECT} />, { wrapper })
    await userEvent.click(screen.getByRole('button', { name: /add member/i }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByLabelText('Username or email address')
    return within(dialog).findByRole('combobox', { name: 'Role' })
  }

  it.each([
    // An Owner can make another Owner; no other role hands out its own rank
    ['Owner', ['Owner', 'Admin', 'Lead', 'Member']],
    ['Admin', ['Lead', 'Member']],
    ['Lead', ['Member']],
  ])('offers a project %s only the roles they may assign', async (roleName, offered) => {
    viewer = { role: roleName, isSystemAdmin: false }

    expect(await offeredBy(await openDialog())).toEqual(offered)
  })

  it('offers a system admin every role', async () => {
    viewer = { role: 'Admin', isSystemAdmin: true }

    expect(await offeredBy(await openDialog())).toEqual(['Owner', 'Admin', 'Lead', 'Member'])
  })

  it('has nothing to offer someone in the lowest role, and cannot add', async () => {
    viewer = { role: 'Member', isSystemAdmin: false }
    const picker = await openDialog()
    await userEvent.type(screen.getByLabelText('Username or email address'), 'ada')

    expect(picker).toHaveTextContent('Select role...')
    expect(screen.getByRole('button', { name: 'Add Member' })).toBeDisabled()
  })
})

describe('the Members tab', () => {
  const renderTab = async () => {
    render(<MembersTab projectId={PROJECT} projectKey={PROJECT} />, { wrapper })
    await screen.findByText('Mia')
  }
  /** The card of a member: the closest ancestor that holds exactly that name. */
  const cardOf = (name: string) =>
    screen.getByText(name).closest('[data-slot="card"]') as HTMLElement

  it('lets an Admin change only members below them, to roles below their own', async () => {
    await renderTab()

    // Members of the same or a higher rank: a badge, no picker, no remove button
    for (const name of ['Olga', 'Anna']) {
      expect(within(cardOf(name)).queryByRole('combobox')).not.toBeInTheDocument()
      expect(within(cardOf(name)).queryByTitle('Remove from Project')).not.toBeInTheDocument()
      expect(within(cardOf(name)).queryByRole('checkbox')).not.toBeInTheDocument()
    }
    // Members below: a picker without Owner and Admin
    for (const name of ['Lars', 'Mia']) {
      expect(await offeredBy(within(cardOf(name)).getByRole('combobox'))).toEqual([
        'Lead',
        'Member',
      ])
      expect(within(cardOf(name)).getByTitle('Remove from Project')).toBeInTheDocument()
    }
  })

  it('lets an Admin lower their own role, not raise it', async () => {
    await renderTab()

    expect(await offeredBy(within(cardOf('Viewer')).getByRole('combobox'))).toEqual([
      'Admin',
      'Lead',
      'Member',
    ])
  })

  it('lets a system admin change anyone to any role', async () => {
    viewer = { role: 'Admin', isSystemAdmin: true }
    await renderTab()

    for (const name of ['Olga', 'Anna', 'Mia']) {
      expect(await offeredBy(within(cardOf(name)).getByRole('combobox'))).toEqual([
        'Owner',
        'Admin',
        'Lead',
        'Member',
      ])
    }
  })
})
