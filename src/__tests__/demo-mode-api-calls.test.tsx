/**
 * Demo mode runs in the browser and must not call the app's API (PUNT-439,
 * PUNT-476). Everything here runs against the real demo storage with `fetch`
 * stubbed: after each test nothing may have been sent, and `apiFetch()` may
 * not have had to refuse anything (it would say so with `console.error`).
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentList } from '@/components/admin/agent-list'
import { ColumnMenu } from '@/components/board/column-menu'
import { ProfileTab } from '@/components/profile/profile-tab'
import { ReauthDialog } from '@/components/profile/reauth-dialog'
import { SecurityTab } from '@/components/profile/security-tab'
import { FileUpload } from '@/components/tickets/file-upload'
import { MoveToProjectDialog } from '@/components/tickets/move-to-project-dialog'
import { useUploadConfig } from '@/hooks/queries/use-attachments'
import {
  useAddMember,
  useAvailableUsers,
  useProjectMembers,
  useRemoveMember,
  useUpdateMember,
} from '@/hooks/queries/use-members'
import { useProjectDetail } from '@/hooks/queries/use-projects'
import { useTicketsByProject } from '@/hooks/queries/use-tickets'
import { redoColumnDelete, undoColumnDelete } from '@/lib/actions/column-undo'
import { applyAdminAction } from '@/lib/admin-undo'
import { getDataProvider } from '@/lib/data-provider'
import { demoStorage } from '@/lib/demo'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'

vi.mock('@/lib/toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/toast')>()),
  showToast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))

const PROJECT = 'demo-project-1'
const OTHER = 'demo-project-2'
const KEY = 'MOBILE'

const roleId = (name: string) =>
  demoStorage.getRoles(PROJECT).find((role) => role.name === name)?.id as string
const member = (name: string) => {
  const found = demoStorage.getMembers(PROJECT).find((m) => m.user.name === name)
  if (!found) throw new Error(`no member ${name}`)
  return found
}
const SARAH = 'Sarah Chen'

let client: QueryClient
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}
async function answer<T>(hook: () => { isSuccess: boolean; data: T | undefined }): Promise<T> {
  const { result } = renderHook(hook, { wrapper })
  await waitFor(() => expect(result.current.isSuccess).toBe(true))
  return result.current.data as T
}

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'true')
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('demo mode sent a request')))
  vi.spyOn(console, 'error').mockImplementation(() => {})
  // The suite's localStorage is a mock that stores nothing
  const stored = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  })
  demoStorage.initialize()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(() => {
  const refused = vi.mocked(console.error).mock.calls.filter(([m]) => `${m}`.includes('API'))
  const sent = vi.mocked(fetch).mock.calls
  cleanup()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  expect(sent).toEqual([])
  expect(refused).toEqual([])
})

describe('board load', () => {
  it('reads the project and its settings from the browser', async () => {
    expect(await answer(() => useProjectDetail(KEY))).toMatchObject({
      id: PROJECT,
      key: KEY,
      effectiveShowAddColumnButton: true,
    })
  })

  it('reads the upload limits from the browser', async () => {
    expect(await answer(() => useUploadConfig())).toMatchObject({ maxAttachmentsPerTicket: 20 })
  })
})

/** A column's menu on a board whose filters hide every card. */
function MenuOfEmptyLookingColumn({ columnId }: { columnId: string }) {
  const { getColumns } = useBoardStore()
  const all = getColumns(PROJECT)
  const own = all.find((c) => c.id === columnId)
  return own ? (
    <ColumnMenu
      column={{ ...own, tickets: [] }}
      projectId={PROJECT}
      projectKey={KEY}
      allColumns={all}
    />
  ) : null
}

describe('deleting a column', () => {
  const columns = () => demoStorage.getColumnsWithTickets(PROJECT)
  const held = (id: string) =>
    columns()
      .find((c) => c.id === id)
      ?.tickets.map((t) => t.id)

  it('moves every ticket, hidden or not, and undo and redo are stored too', async () => {
    const before = columns()
    const [target, doomed] = before
    const ids = doomed.tickets.map((t) => t.id)
    expect(ids.length).toBeGreaterThan(1)
    useBoardStore.setState({ projects: { [PROJECT]: before }, _hasHydrated: true })
    useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })

    // Radix asks for it; jsdom does not have it
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )
    const user = userEvent.setup()
    render(<MenuOfEmptyLookingColumn columnId={doomed.id} />, { wrapper })
    await user.click(screen.getByRole('button'))
    await user.click(await screen.findByRole('menuitem', { name: 'Delete column' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain(`${ids.length} tickets`)
    await user.click(screen.getByRole('button', { name: 'Delete column' }))

    await waitFor(() => expect(useUndoStore.getState().undoStack).toHaveLength(1))
    expect(columns().some((c) => c.id === doomed.id)).toBe(false)
    const merged = [...target.tickets.map((t) => t.id), ...ids]
    expect(held(target.id)).toEqual(merged)

    const undo = useUndoStore.getState().popUndo()
    if (!undo) throw new Error('nothing to undo')
    expect(await undoColumnDelete(undo, client)).toBe(true)
    const restored = columns()[1]
    expect(columns().map((c) => c.name)).toEqual(before.map((c) => c.name))
    expect(restored.tickets.map((t) => t.id)).toEqual(ids)
    expect(held(target.id)).toEqual(target.tickets.map((t) => t.id))
    // The board shows what is stored
    expect(useBoardStore.getState().getColumns(PROJECT)).toEqual(columns())

    const redo = useUndoStore.getState().popRedo()
    if (!redo) throw new Error('nothing to redo')
    expect(await redoColumnDelete(redo, client)).toBe(true)
    expect(columns()).toHaveLength(before.length - 1)
    expect(held(target.id)).toEqual(merged)
  })
})

describe('members', () => {
  it('a role change is stored, and the list shows the new role', async () => {
    const { result } = renderHook(() => useUpdateMember(PROJECT), { wrapper })
    await act(() =>
      result.current.mutateAsync({ memberId: member(SARAH).id, roleId: roleId('Member') }),
    )

    const list = await answer(() => useProjectMembers(PROJECT))
    expect(list.find((m) => m.user.name === SARAH)?.role.name).toBe('Member')
  })

  it('a removed member is offered again, and can be added back', async () => {
    const sarah = member(SARAH)
    const remove = renderHook(() => useRemoveMember(PROJECT), { wrapper }).result
    await act(() => remove.current.mutateAsync(sarah.id))

    const { users } = await answer(() => useAvailableUsers(PROJECT, 'sarah'))
    expect(users.map((u) => u.id)).toEqual([sarah.userId])

    const add = renderHook(() => useAddMember(PROJECT), { wrapper }).result
    await act(() => add.current.mutateAsync({ userId: sarah.userId, roleId: roleId('Member') }))
    expect(member(SARAH).role.name).toBe('Member')
  })

  it('undo and redo of a removal and of a role change act on the browser storage', async () => {
    const sarah = member(SARAH)
    await getDataProvider().removeMember(PROJECT, sarah.id)
    const removal = {
      type: 'memberRemove' as const,
      timestamp: 1,
      projectId: PROJECT,
      members: [
        {
          membershipId: sarah.id,
          projectId: PROJECT,
          userId: sarah.userId,
          userName: SARAH,
          roleId: sarah.roleId,
          roleName: sarah.role.name,
        },
      ],
    }

    const undone = await applyAdminAction(removal, 'undo', 't')
    expect(undone.message).toBe('Restored 1 member (Ctrl+Y to redo)')
    expect(member(SARAH).role.name).toBe('Admin')

    // The entry now names the new membership, so the redo finds it
    if (!undone.applied) throw new Error('nothing applied')
    const redone = await applyAdminAction(undone.applied, 'redo', 't')
    expect(redone.message).toBe('Removed 1 member (Ctrl+Z to undo)')
    expect(() => member(SARAH)).toThrow()
  })

  it('the last Owner stays, as on the server', async () => {
    const owner = member('Demo User')
    const provider = getDataProvider()

    await expect(provider.removeMember(PROJECT, owner.id)).rejects.toMatchObject({ status: 400 })
    await expect(
      provider.updateMember(PROJECT, owner.id, { roleId: roleId('Member') }),
    ).rejects.toMatchObject({ status: 400 })
    expect(member('Demo User').role.name).toBe('Owner')
  })

  it('refuses what the server refuses: unknown role, project, member, person, or one added twice', async () => {
    const provider = getDataProvider()
    const sarah = member(SARAH)
    await expect(
      provider.updateMember(PROJECT, sarah.id, { roleId: 'nope' }),
    ).rejects.toMatchObject({ status: 400 })
    await expect(provider.removeMember('nope', sarah.id)).rejects.toMatchObject({ status: 404 })
    await expect(provider.removeMember(PROJECT, 'nope')).rejects.toMatchObject({ status: 404 })
    await expect(
      provider.addMember(PROJECT, { identifier: 'ghost', roleId: sarah.roleId }),
    ).rejects.toMatchObject({ status: 404 })
    await expect(
      provider.addMember(PROJECT, { identifier: 'SARAH', roleId: sarah.roleId }),
    ).rejects.toMatchObject({ status: 409 })
  })
})

describe("a user's page", () => {
  it('shows the memberships as they are stored, and the projects left to add', async () => {
    const provider = getDataProvider()
    await provider.updateMember(KEY, member(SARAH).id, { roleId: roleId('Member') })
    const backend = demoStorage.getMembers(OTHER).find((m) => m.user.name === SARAH)
    await provider.removeMember(OTHER, backend?.id as string)

    const profile = await provider.getUserProfile('sarah')
    expect(profile).toMatchObject({ name: SARAH, isSelf: false, isViewerAdmin: true })
    expect(profile.projects.map((p) => [p.project.key, p.role.name])).toEqual([
      ['DESIGN', 'Admin'],
      [KEY, 'Member'],
    ])
    expect((await provider.getAvailableProjects('sarah')).map((p) => p.id)).toEqual([OTHER])
    await expect(provider.getUserProfile('ghost')).rejects.toMatchObject({ status: 404 })
  })
})

describe('moving a ticket to another project', () => {
  it('moves it in the browser storage, and the target board is read again', async () => {
    const [ticket] = demoStorage.getTickets(PROJECT)
    const target = renderHook(() => useTicketsByProject(OTHER), { wrapper }).result
    await waitFor(() => expect(target.current.isSuccess).toBe(true))

    render(
      <MoveToProjectDialog
        open
        onOpenChange={() => {}}
        ticket={ticket}
        projectKey={KEY}
        projectId={PROJECT}
      />,
      { wrapper },
    )
    await userEvent.click(await screen.findByText('Backend API'))
    await userEvent.click(screen.getByRole('button', { name: /move ticket/i }))

    await waitFor(() =>
      expect(target.current.data?.some((moved) => moved.id === ticket.id)).toBe(true),
    )
    expect(demoStorage.getTicket(PROJECT, ticket.id)).toBeNull()
  })

  it('refuses the same project and a ticket that is gone', async () => {
    const provider = getDataProvider()
    const [ticket] = demoStorage.getTickets(PROJECT)
    await expect(provider.moveTicketToProject(KEY, ticket.id, PROJECT)).rejects.toMatchObject({
      status: 400,
    })
    await expect(provider.moveTicketToProject(KEY, 'gone', OTHER)).rejects.toMatchObject({
      status: 404,
    })
  })
})

describe('what needs a server is not offered', () => {
  it('no file can be chosen for upload', () => {
    const { container } = render(<FileUpload value={[]} onChange={() => {}} projectKey={KEY} />, {
      wrapper,
    })
    expect(container.querySelector('input[type=file]')).toBeNull()
    expect(screen.getByText('File uploads are not available in demo mode.')).toBeInTheDocument()
  })

  it('there are no agents', async () => {
    render(<AgentList />, { wrapper })
    expect(await screen.findByText(/no agents/i)).toBeInTheDocument()
  })
})

describe('account pages', () => {
  const user = {
    id: 'demo-user',
    name: 'Demo User',
    email: 'demo@punt.app',
    avatar: null,
    avatarColor: null,
    isSystemAdmin: true,
  }

  it('the confirmation dialog asks for no two-factor code', async () => {
    render(
      <ReauthDialog
        open
        onOpenChange={() => {}}
        title="Confirm"
        description="d"
        actionLabel="Go"
        onConfirm={async () => {}}
      />,
    )
    expect(await screen.findByLabelText('Password')).toBeInTheDocument()
    expect(screen.queryByLabelText('2FA Code')).toBeNull()
  })

  it('a new display name is shown, a picture cannot be uploaded', async () => {
    const onUserUpdate = vi.fn()
    const { container } = render(
      <ProfileTab user={user} isDemo onUserUpdate={onUserUpdate} onSessionUpdate={vi.fn()} />,
    )
    await userEvent.clear(screen.getByLabelText('Name'))
    await userEvent.type(screen.getByLabelText('Name'), 'Walker')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(onUserUpdate).toHaveBeenCalledWith({ name: 'Walker' })
    expect(container.querySelector('input[type=file]')).toBeDisabled()
  })

  it('a new email address is shown', async () => {
    const onUserUpdate = vi.fn()
    render(
      <SecurityTab user={user} isDemo onUserUpdate={onUserUpdate} onSessionUpdate={vi.fn()} />,
      { wrapper },
    )
    await userEvent.type(screen.getByLabelText('New Email Address'), 'walk@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Change Email' }))
    await userEvent.type(await screen.findByLabelText('Password'), 'x')
    await userEvent.click(screen.getByRole('button', { name: 'Change Email' }))

    await waitFor(() => expect(onUserUpdate).toHaveBeenCalledWith({ email: 'walk@example.com' }))
  })
})
