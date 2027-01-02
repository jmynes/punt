/**
 * Ctrl+Z / Ctrl+Y on the pages that share the admin undo stacks: a project's
 * Members and Roles tabs, a user's page and the admin Users page. The pages are rendered whole (the
 * server is `apiFetch`, mocked), because the bugs were in how each page used
 * the stacks:
 *
 *   - an undo whose request failed left its entry on the redo stack
 *   - a page took entries it could not apply, or applied them to the wrong user
 *   - the app-wide ticket undo ran on the same key press
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import UserProfilePage from '@/app/(app)/users/[username]/page'
import { UserList } from '@/components/admin/user-list'
import { apiFetch } from '@/lib/base-path'
import { showToast } from '@/lib/toast'
import { type MemberSnapshot, useAdminUndoStore } from '@/stores/admin-undo-store'
import { MembersTab } from '../members-tab'
import { RolesTab } from '../roles-tab'

vi.mock('@/lib/base-path', () => ({
  apiFetch: vi.fn(),
  withBasePath: (path: string) => path,
  assetUrl: (path: string) => path,
}))
vi.mock('@/lib/toast', () => ({
  showToast: { success: vi.fn(), error: vi.fn(), withUndo: vi.fn(), info: vi.fn() },
}))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: () => 'tab-1' }))
vi.mock('@/hooks/use-current-user', () => ({
  useCurrentUser: () => ({ id: 'viewer', username: 'viewer', name: 'Viewer', isSystemAdmin: true }),
  useIsSystemAdmin: () => ({ isSystemAdmin: true, isLoading: false }),
  useIsAuthenticated: () => ({ isAuthenticated: true, isLoading: false }),
}))
vi.mock('@/hooks/use-permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/use-permissions')>()),
  useHasPermission: () => true,
  useIsSystemAdmin: () => true,
  useMyRealPermissions: () => ({ data: undefined }),
  useMyPermissions: () => ({ permissions: [], isLoading: false }),
  // The viewer is a system admin: every role can be assigned
  useRoleAssigner: () => ({ isSystemAdmin: true, rolePosition: null }),
  // A system admin: every role can be edited and every permission granted
  useRoleManager: () => ({ isSystemAdmin: true, rolePosition: null, permissions: [] }),
}))
vi.mock('next/navigation', () => ({
  useParams: () => ({ username: 'bob' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/users/bob',
}))

const mockApiFetch = vi.mocked(apiFetch)

const PROJECT = 'p1'
const OTHER_PROJECT = 'p2'
const ADA = 'user-ada'
const BOB = 'user-bob'

const snapshot = (overrides: Partial<MemberSnapshot> = {}): MemberSnapshot => ({
  membershipId: 'm-ada',
  projectId: PROJECT,
  userId: ADA,
  userName: 'Ada',
  roleId: 'role-member',
  roleName: 'Member',
  ...overrides,
})

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

/** Bob as GET /api/users/bob returns him: a member of both projects. */
const bobDetails = {
  id: BOB,
  username: 'bob',
  email: null,
  name: 'Bob',
  avatar: null,
  avatarColor: null,
  isSystemAdmin: false,
  isActive: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  projects: [PROJECT, OTHER_PROJECT].map((id) => ({
    id: `m-bob-${id}`,
    roleId: 'role-member',
    role: { id: 'role-member', name: 'Member' },
    project: { id, name: id, key: id.toUpperCase(), color: null, roles: [] },
  })),
  _count: { projects: 2 },
  isSelf: false,
  isViewerAdmin: true,
}

type Write = { method: string; url: string; body: unknown }
let writes: Write[]
/** What the server answers to a GET, by path; any other read gets an empty list. */
let reads: Record<string, unknown>
/** How the server answers a write; reads get empty lists. */
let answerWrite: (write: Write) => Response

function installServer() {
  writes = []
  reads = {}
  answerWrite = () => json({ id: 'm-new' })
  mockApiFetch.mockImplementation(async (input, init) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (method !== 'GET') {
      const write = { method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined }
      writes.push(write)
      return answerWrite(write)
    }
    if (url === '/api/users/bob') return json(bobDetails)
    if (url.includes('/roles/reset-defaults')) return json(null)
    const read = Object.entries(reads).find(([path]) => url.split('?')[0] === path)
    return json(read ? read[1] : [])
  })
}

type Page = 'members' | 'roles' | 'user' | 'users'

function renderPage(page: Page) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const view = render(
    <QueryClientProvider client={queryClient}>
      {page === 'members' && <MembersTab projectId={PROJECT} projectKey="ONE" />}
      {page === 'roles' && <RolesTab projectId={PROJECT} projectKey="ONE" />}
      {page === 'user' && <UserProfilePage />}
      {page === 'users' && <UserList />}
    </QueryClientProvider>,
  )
  return { ...view, queryClient }
}

/** Resolves when the page has rendered its content (its key handler is mounted before that). */
async function pageReady(page: Page) {
  if (page === 'user') await screen.findAllByText('Bob')
  else await waitFor(() => expect(mockApiFetch).toHaveBeenCalled())
}

const press = (key: string, modifiers: { shiftKey?: boolean } = {}) =>
  act(async () => {
    fireEvent.keyDown(document.body, { key, ctrlKey: true, ...modifiers })
    // let the requests and the store updates settle
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

const stacks = () => {
  const { undoStack, redoStack } = useAdminUndoStore.getState()
  return { undoStack, redoStack }
}

/** Stands in for the app-wide ticket undo handler: a keydown listener on window. */
let appWideHandler: ReturnType<typeof vi.fn<(event: KeyboardEvent) => void>>

beforeEach(() => {
  vi.clearAllMocks()
  useAdminUndoStore.getState().clear()
  installServer()
  appWideHandler = vi.fn()
  window.addEventListener('keydown', appWideHandler)
})

afterEach(() => {
  window.removeEventListener('keydown', appWideHandler)
})

describe.each(['members', 'roles'] as const)('project %s tab', (page) => {
  it('an undo that fails on the server stays on the undo stack and is reported', async () => {
    useAdminUndoStore.getState().pushMemberRemove(PROJECT, [snapshot()])
    const entry = stacks().undoStack[0]
    answerWrite = () => json({ error: 'Internal server error' }, 500)
    renderPage(page)
    await pageReady(page)

    await press('z')

    expect(writes).toEqual([
      {
        method: 'POST',
        url: `/api/projects/${PROJECT}/members`,
        body: { userId: ADA, roleId: 'role-member' },
      },
    ])
    expect(stacks()).toEqual({ undoStack: [entry], redoStack: [] })
    expect(showToast.error).toHaveBeenCalledWith('Failed to undo: Internal server error')
    expect(showToast.success).not.toHaveBeenCalled()
  })

  it('an undo the server refuses is removed, and the next Ctrl+Z undoes the entry below', async () => {
    const store = useAdminUndoStore.getState()
    store.pushMemberRemove(PROJECT, [snapshot({ userId: BOB, userName: 'Bob' })])
    store.pushMemberRemove(PROJECT, [snapshot()])
    // Ada was added again by someone else in the meantime; Bob was not
    answerWrite = (write) =>
      (write.body as { userId: string }).userId === ADA
        ? json({ error: 'User is already a member of this project' }, 400)
        : json({ id: 'm-bob-2' })
    renderPage(page)
    await pageReady(page)

    await press('z')

    expect(showToast.error).toHaveBeenCalledWith(
      'This action could not be undone and was removed from history: User is already a member of this project',
    )
    expect(showToast.success).not.toHaveBeenCalled()
    expect(stacks()).toMatchObject({
      undoStack: [{ type: 'memberRemove', members: [{ userId: BOB }] }],
      redoStack: [],
    })

    await press('z')

    expect(showToast.success).toHaveBeenCalledWith('Restored 1 member (Ctrl+Y to redo)')
    expect(stacks()).toMatchObject({
      undoStack: [],
      redoStack: [{ type: 'memberRemove', members: [{ userId: BOB, membershipId: 'm-bob-2' }] }],
    })
  })

  it('a redo the server refuses is removed from the redo stack', async () => {
    useAdminUndoStore.getState().pushMemberAdd(PROJECT, [snapshot()])
    renderPage(page)
    await pageReady(page)
    await press('z')
    expect(stacks().redoStack).toHaveLength(1)
    writes.length = 0
    answerWrite = () => json({ error: 'User not found' }, 404)

    await press('y')

    expect(writes).toHaveLength(1)
    expect(stacks()).toEqual({ undoStack: [], redoStack: [] })
    expect(showToast.error).toHaveBeenCalledWith(
      'This action could not be redone and was removed from history: User not found',
    )
  })

  it('undo, redo, undo of a removal: each removal targets the membership that exists', async () => {
    useAdminUndoStore.getState().pushMemberRemove(PROJECT, [snapshot({ membershipId: 'm-gone' })])
    let created = 0
    answerWrite = (write) =>
      write.method === 'POST' ? json({ id: `m-new-${++created}` }) : json({})
    renderPage(page)
    await pageReady(page)

    await press('z') // add again -> m-new-1
    await press('z', { shiftKey: true }) // remove m-new-1
    await press('z') // add again -> m-new-2
    await press('y') // remove m-new-2

    expect(writes.map((write) => `${write.method} ${write.url}`)).toEqual([
      `POST /api/projects/${PROJECT}/members`,
      `DELETE /api/projects/${PROJECT}/members/m-new-1`,
      `POST /api/projects/${PROJECT}/members`,
      `DELETE /api/projects/${PROJECT}/members/m-new-2`,
    ])
    expect(showToast.error).not.toHaveBeenCalled()
  })

  it('leaves the entries of other pages on the stack', async () => {
    const store = useAdminUndoStore.getState()
    store.pushMemberRemove(PROJECT, [snapshot()])
    store.pushMemberRemove(OTHER_PROJECT, [snapshot({ projectId: OTHER_PROJECT })])
    store.pushUserDisable([
      { id: ADA, username: 'ada', name: 'Ada', email: '', isSystemAdmin: false, isActive: true },
    ])
    const [mine, otherProject, usersPage] = stacks().undoStack
    renderPage(page)
    await pageReady(page)

    await press('z')

    expect(writes.map((write) => write.url)).toEqual([`/api/projects/${PROJECT}/members`])
    expect(stacks().undoStack).toEqual([otherProject, usersPage])
    expect(stacks().redoStack).toHaveLength(1)
    expect(stacks().redoStack[0]).toMatchObject({ type: mine.type, projectId: PROJECT })

    // Nothing of this project is left to undo: the others stay untouched
    await press('z')
    expect(writes).toHaveLength(1)
    expect(stacks().undoStack).toEqual([otherProject, usersPage])
  })

  it('undoes a role change that was made on the user page', async () => {
    useAdminUndoStore.getState().pushMemberRoleChange({
      membershipId: 'm-ada',
      projectId: PROJECT,
      targetUserId: ADA,
      userName: 'Ada',
      previousRoleId: 'role-member',
      previousRoleName: 'Member',
      newRoleId: 'role-admin',
      newRoleName: 'Admin',
    })
    renderPage(page)
    await pageReady(page)

    await press('z')

    expect(writes).toEqual([
      {
        method: 'PATCH',
        url: `/api/projects/${PROJECT}/members/m-ada`,
        body: { roleId: 'role-member' },
      },
    ])
    expect(stacks().undoStack).toHaveLength(0)
    expect(stacks().redoStack).toHaveLength(1)
  })

  it('keeps the key press from the app-wide ticket undo', async () => {
    useAdminUndoStore.getState().pushMemberRemove(PROJECT, [snapshot()])
    renderPage(page)
    await pageReady(page)

    await press('z')
    await press('y')
    await press('z', { shiftKey: true })

    expect(appWideHandler).not.toHaveBeenCalled()
  })

  it('leaves Ctrl+Z in a text field to the field', async () => {
    useAdminUndoStore.getState().pushMemberRemove(PROJECT, [snapshot()])
    renderPage(page)
    await pageReady(page)
    const field = document.createElement('input')
    document.body.appendChild(field)

    await act(async () => {
      fireEvent.keyDown(field, { key: 'z', ctrlKey: true })
    })
    field.remove()

    expect(writes).toEqual([])
    expect(stacks().undoStack).toHaveLength(1)
  })
})

describe("a user's page", () => {
  it('an undo that fails on the server stays on the undo stack and is reported', async () => {
    useAdminUndoStore.getState().pushMemberRoleChange({
      membershipId: `m-bob-${PROJECT}`,
      projectId: PROJECT,
      targetUserId: BOB,
      userName: 'Bob',
      previousRoleId: 'role-gone',
      previousRoleName: 'Reviewer',
      newRoleId: 'role-member',
      newRoleName: 'Member',
    })
    const entry = stacks().undoStack[0]
    answerWrite = () => json({ error: 'Internal server error' }, 500)
    renderPage('user')
    await pageReady('user')

    await press('z')

    expect(stacks()).toEqual({ undoStack: [entry], redoStack: [] })
    expect(showToast.error).toHaveBeenCalledWith('Failed to undo: Internal server error')

    // a retry sends the request again
    await press('z')
    expect(writes).toHaveLength(2)
  })

  it('a failed undo does not clear what could still be redone', async () => {
    const store = useAdminUndoStore.getState()
    store.pushMemberRemove(PROJECT, [snapshot({ userId: BOB, userName: 'Bob' })])
    store.pushMemberRoleChange({
      membershipId: `m-bob-${OTHER_PROJECT}`,
      projectId: OTHER_PROJECT,
      targetUserId: BOB,
      userName: 'Bob',
      previousRoleId: 'role-gone',
      previousRoleName: 'Reviewer',
      newRoleId: 'role-member',
      newRoleName: 'Member',
    })
    renderPage('user')
    await pageReady('user')
    await press('z') // role change undone
    expect(stacks().redoStack).toHaveLength(1)
    answerWrite = () => json({ error: 'Internal server error' }, 500)

    await press('z') // undo of the removal fails

    expect(stacks().undoStack).toHaveLength(1)
    expect(stacks().redoStack).toHaveLength(1)
    expect(stacks().redoStack[0].type).toBe('memberRoleChange')

    answerWrite = () => json({ error: 'User is already a member of this project' }, 400)

    await press('z') // and is then refused: the entry goes, the redo stack stays

    expect(stacks().undoStack).toHaveLength(0)
    expect(stacks().redoStack).toHaveLength(1)
    expect(stacks().redoStack[0].type).toBe('memberRoleChange')
  })

  it("does not apply another user's entry to this user", async () => {
    // Recorded on Ada's page: Ada was added to p1. Bob is a member of p1 too.
    useAdminUndoStore.getState().pushMemberAdd(PROJECT, [snapshot()])
    const entry = stacks().undoStack[0]
    renderPage('user')
    await pageReady('user')

    await press('z')

    // Bob's membership must not be removed, and Ada's entry stays for a page that can apply it
    expect(writes).toEqual([])
    expect(stacks()).toEqual({ undoStack: [entry], redoStack: [] })
  })

  it("undoes this user's own entries with the membership they recorded", async () => {
    useAdminUndoStore
      .getState()
      .pushMemberAdd(PROJECT, [
        snapshot({ membershipId: `m-bob-${PROJECT}`, userId: BOB, userName: 'Bob' }),
      ])
    renderPage('user')
    await pageReady('user')

    await press('z')

    expect(writes).toEqual([
      {
        method: 'DELETE',
        url: `/api/projects/${PROJECT}/members/m-bob-${PROJECT}`,
        body: undefined,
      },
    ])
    expect(stacks().undoStack).toHaveLength(0)
    expect(stacks().redoStack).toHaveLength(1)
  })

  it('keeps the key press from the app-wide ticket undo', async () => {
    renderPage('user')
    await pageReady('user')

    await press('z')
    await press('y')

    expect(appWideHandler).not.toHaveBeenCalled()
  })

  it('leaves Ctrl+Z in a text field to the field', async () => {
    useAdminUndoStore
      .getState()
      .pushMemberAdd(PROJECT, [
        snapshot({ membershipId: `m-bob-${PROJECT}`, userId: BOB, userName: 'Bob' }),
      ])
    renderPage('user')
    await pageReady('user')
    const field = document.createElement('input')
    document.body.appendChild(field)

    await act(async () => {
      fireEvent.keyDown(field, { key: 'z', ctrlKey: true })
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    field.remove()

    expect(writes).toEqual([])
    expect(stacks().undoStack).toHaveLength(1)
  })
})

describe('the admin Users page', () => {
  const ada = {
    id: ADA,
    username: 'ada',
    name: 'Ada',
    email: '',
    isSystemAdmin: false,
    isActive: false,
  }

  it('undoes its own entries and leaves member entries on the stack', async () => {
    const store = useAdminUndoStore.getState()
    store.pushUserDisable([ada])
    store.pushMemberRemove(PROJECT, [snapshot()])
    const memberEntry = stacks().undoStack[1]
    renderPage('users')
    await pageReady('users')

    await press('z')
    await press('z')

    expect(writes).toEqual([
      { method: 'PATCH', url: '/api/admin/users/ada', body: { isActive: true } },
    ])
    expect(stacks().undoStack).toEqual([memberEntry])
    expect(stacks().redoStack).toHaveLength(1)
  })

  // The server applies a user change only while the admin's password
  // confirmation is fresh, and otherwise asks for it with a 400. That answer
  // must not cost the admin the entry: the page asks, then undoes.
  it('Ctrl+Z with no valid password confirmation: keeps the entry, asks, then undoes', async () => {
    useAdminUndoStore.getState().pushUserDisable([ada])
    const entry = stacks().undoStack[0]
    let confirmed = false
    answerWrite = (write) => {
      if (write.url === '/api/me/reauth') {
        confirmed = true
        return json({ success: true })
      }
      return confirmed
        ? json({})
        : json({ error: 'Password is required to confirm this action', reauthRequired: true }, 400)
    }
    renderPage('users')
    await pageReady('users')

    await press('z')

    expect(await screen.findByText('Confirm Undo')).toBeDefined()
    expect(stacks()).toEqual({ undoStack: [entry], redoStack: [] })
    expect(showToast.error).not.toHaveBeenCalled()

    // A second Ctrl+Z while the dialog is open changes nothing either
    await press('z')
    expect(stacks()).toEqual({ undoStack: [entry], redoStack: [] })

    fireEvent.change(await screen.findByLabelText('Password'), {
      target: { value: 'the admin password' },
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
      await new Promise((resolve) => setTimeout(resolve, 50))
    })

    const undo = { method: 'PATCH', url: '/api/admin/users/ada', body: { isActive: true } }
    expect(writes.filter((write) => write.url !== '/api/me/reauth').at(-1)).toEqual(undo)
    expect(writes.filter((write) => write.url === '/api/me/reauth')).toEqual([
      {
        method: 'POST',
        url: '/api/me/reauth',
        body: { purpose: 'admin-users', password: 'the admin password' },
      },
    ])
    // The confirmation came before the request that passed
    expect(writes.findIndex((write) => write.url === '/api/me/reauth')).toBe(writes.length - 2)
    expect(stacks().undoStack).toHaveLength(0)
    expect(stacks().redoStack).toHaveLength(1)
    expect(showToast.error).not.toHaveBeenCalled()
    expect(showToast.success).toHaveBeenCalledWith('Re-enabled 1 user (Ctrl+Y to redo)')
  })

  it('keeps the key press from the app-wide ticket undo', async () => {
    renderPage('users')
    await pageReady('users')

    await press('z')
    await press('y')

    expect(appWideHandler).not.toHaveBeenCalled()
  })
})

// The pages with data on them, used through their own controls: what a click
// records is what Ctrl+Z later sends.
describe('through the controls of the page', () => {
  const role = (id: string, name: string, position: number) => ({
    id,
    name,
    color: '#3b82f6',
    description: null,
    isDefault: true,
    position,
    permissions: ['members.manage'],
    memberCount: 1,
  })
  const roles = [
    role('role-owner', 'Owner', 0),
    role('role-admin', 'Admin', 1),
    role('role-member', 'Member', 2),
  ]
  const member = (id: string, userId: string, name: string, roleId: string) => ({
    id,
    roleId,
    overrides: null,
    userId,
    projectId: PROJECT,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    user: {
      id: userId,
      username: name.toLowerCase(),
      name,
      email: `${name.toLowerCase()}@example.com`,
      avatar: null,
      avatarColor: null,
    },
    role: roles.find((r) => r.id === roleId),
  })
  const members = [
    member('m-viewer', 'viewer', 'Viewer', 'role-owner'),
    member('m-ada', ADA, 'Ada', 'role-member'),
    member('m-bob', BOB, 'Bob', 'role-member'),
  ]
  const account = (id: string, name: string, overrides: Record<string, unknown> = {}) => ({
    id,
    username: name.toLowerCase(),
    name,
    email: `${name.toLowerCase()}@example.com`,
    avatar: null,
    avatarColor: null,
    isSystemAdmin: false,
    isActive: true,
    totpEnabled: false,
    hasMcpApiKey: false,
    hasClaudeChat: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastLoginAt: null,
    _count: { projects: 1 },
    ...overrides,
  })

  beforeEach(() => {
    reads = {
      [`/api/projects/${PROJECT}/members`]: members,
      [`/api/projects/${PROJECT}/roles`]: roles,
      '/api/admin/users': [
        account('viewer', 'Viewer', { isSystemAdmin: true }),
        account(ADA, 'Ada'),
        account(BOB, 'Bob', { isActive: false }),
      ],
    }
  })

  /** Lets the requests a click started, and the state they change, settle. */
  const settle = (ms = 50) =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms))
    })
  const click = async (element: HTMLElement) => {
    fireEvent.click(element)
    await settle()
  }
  /** Every write succeeds; a membership the server creates gets a new id. */
  const acceptWrites = () => {
    let created = 0
    answerWrite = (write) =>
      json(write.method === 'POST' ? { id: `m-new-${++created}` } : { success: true })
  }

  it('Members tab: remove with the button, then Ctrl+Z, Ctrl+Y', async () => {
    acceptWrites()
    renderPage('members')
    await screen.findByText('Ada')

    await click(screen.getAllByTitle('Remove from Project')[0])
    await click(screen.getByRole('button', { name: 'Remove' }))

    expect(writes).toEqual([{ method: 'DELETE', url: `/api/projects/${PROJECT}/members/m-ada` }])
    expect(stacks().undoStack).toMatchObject([
      {
        type: 'memberRemove',
        projectId: PROJECT,
        members: [{ membershipId: 'm-ada', userId: ADA }],
      },
    ])

    writes.length = 0
    await press('z')
    await press('y')

    expect(writes).toEqual([
      {
        method: 'POST',
        url: `/api/projects/${PROJECT}/members`,
        body: { userId: ADA, roleId: 'role-member' },
      },
      { method: 'DELETE', url: `/api/projects/${PROJECT}/members/m-new-1` },
    ])
    expect(stacks()).toMatchObject({ undoStack: [{ type: 'memberRemove' }], redoStack: [] })
  })

  it('Members tab: remove everyone selected, then Ctrl+Z', async () => {
    acceptWrites()
    renderPage('members')
    await screen.findByText('Ada')

    // "Select all" leaves the viewer's own row out
    await click(screen.getByRole('button', { name: 'Select all' }))
    await click(screen.getByRole('button', { name: 'Remove' }))
    await click(screen.getByRole('button', { name: 'Remove 2 Members' }))

    expect(writes).toEqual([
      { method: 'DELETE', url: `/api/projects/${PROJECT}/members/m-ada` },
      { method: 'DELETE', url: `/api/projects/${PROJECT}/members/m-bob` },
    ])

    writes.length = 0
    await press('z')

    expect(writes).toEqual([
      {
        method: 'POST',
        url: `/api/projects/${PROJECT}/members`,
        body: { userId: ADA, roleId: 'role-member' },
      },
      {
        method: 'POST',
        url: `/api/projects/${PROJECT}/members`,
        body: { userId: BOB, roleId: 'role-member' },
      },
    ])
    // The redo will remove the memberships that exist now
    expect(stacks()).toMatchObject({
      undoStack: [],
      redoStack: [{ members: [{ membershipId: 'm-new-1' }, { membershipId: 'm-new-2' }] }],
    })
  })

  it('User page: remove from a project with the button, then Ctrl+Z', async () => {
    acceptWrites()
    renderPage('user')
    await pageReady('user')

    await click(screen.getAllByTitle('Remove from project')[0])
    await click(screen.getByRole('button', { name: 'Remove' }))

    expect(writes).toEqual([{ method: 'DELETE', url: '/api/projects/P1/members/m-bob-p1' }])
    expect(stacks().undoStack).toMatchObject([
      { type: 'memberRemove', members: [{ membershipId: 'm-bob-p1', userId: BOB }] },
    ])

    writes.length = 0
    await press('z')

    expect(writes).toEqual([
      {
        method: 'POST',
        url: `/api/projects/${PROJECT}/members`,
        body: { userId: BOB, roleId: 'role-member' },
      },
    ])
    expect(stacks()).toMatchObject({
      undoStack: [],
      redoStack: [{ type: 'memberRemove', members: [{ membershipId: 'm-new-1' }] }],
    })
  })

  it('User page: the project pages visited before show the change without a reload', async () => {
    acceptWrites()
    const { queryClient } = renderPage('user')
    await pageReady('user')
    const shown = (projectId: string) => [
      ['members', 'project', projectId],
      ['roles', 'project', projectId],
      ['available-users', 'project', projectId],
    ]
    const keys = [...shown(PROJECT), ...shown(OTHER_PROJECT)]
    for (const key of keys) queryClient.setQueryData(key, [])
    const stale = () => keys.filter((key) => queryClient.getQueryState(key)?.isInvalidated)

    await click(screen.getAllByTitle('Remove from project')[0])
    await click(screen.getByRole('button', { name: 'Remove' }))
    expect(stale()).toEqual(shown(PROJECT))
    for (const key of keys) queryClient.setQueryData(key, [])
    expect(stale()).toEqual([])

    // (the undo of a change made here as well)
    await press('z')
    expect(stale()).toEqual(shown(PROJECT))
  })

  it('Users page: disable and promote the selected users, then Ctrl+Z twice', async () => {
    acceptWrites()
    renderPage('users')
    await screen.findByText('Ada')

    // Narrow and sort the list first: the selection is made on what is shown
    fireEvent.change(screen.getByPlaceholderText('Search by name or email...'), {
      target: { value: 'a' },
    })
    await settle(400)
    await click(screen.getByRole('button', { name: /^Name/ }))
    await click(screen.getByRole('button', { name: 'Select all other Users' }))
    await click(screen.getByRole('button', { name: 'Disable' }))
    await click(screen.getByRole('button', { name: 'Confirm' }))
    // Bob is disabled already: only Ada changes
    expect(writes).toEqual([
      { method: 'PATCH', url: '/api/admin/users/ada', body: { isActive: false } },
    ])
    writes.length = 0
    await click(screen.getByRole('button', { name: 'Select all other Users' }))
    await click(screen.getByRole('button', { name: 'Make Admin' }))
    await click(screen.getByRole('button', { name: 'Confirm' }))
    const promote = { isSystemAdmin: true }
    expect(writes).toEqual([
      { method: 'PATCH', url: '/api/admin/users/ada', body: promote },
      { method: 'PATCH', url: '/api/admin/users/bob', body: promote },
    ])
    expect(stacks().undoStack).toMatchObject([{ type: 'userDisable' }, { type: 'userMakeAdmin' }])

    writes.length = 0
    await press('z')
    await press('z')

    const demote = { isSystemAdmin: false }
    expect(writes).toEqual([
      { method: 'PATCH', url: '/api/admin/users/ada', body: demote },
      { method: 'PATCH', url: '/api/admin/users/bob', body: demote },
      { method: 'PATCH', url: '/api/admin/users/ada', body: { isActive: true } },
    ])
    expect(stacks()).toMatchObject({
      undoStack: [],
      redoStack: [{ type: 'userMakeAdmin' }, { type: 'userDisable' }],
    })
  })

  it('Roles tab: move a member into a role, then Ctrl+Z', async () => {
    acceptWrites()
    renderPage('roles')
    await screen.findByText('Appearance')

    await click(screen.getByRole('button', { name: /^Admin/ }))
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Permissions' }))
    await settle()
    await click(screen.getByRole('checkbox', { name: 'Manage labels' }))
    await click(screen.getByRole('button', { name: 'Enable All' }))
    await click(screen.getByRole('button', { name: 'Cancel' }))
    // Edits to the role that were cancelled are not requests
    expect(writes).toEqual([])
    fireEvent.mouseDown(screen.getByRole('tab', { name: /^Members/ }))
    await settle()
    fireEvent.change(screen.getByPlaceholderText('Search users to add...'), {
      target: { value: 'b' },
    })
    await settle(400)
    await click(screen.getByRole('button', { name: /Bob/ }))

    const memberUrl = `/api/projects/${PROJECT}/members/m-bob`
    expect(writes).toEqual([{ method: 'PATCH', url: memberUrl, body: { roleId: 'role-admin' } }])
    expect(stacks().undoStack).toMatchObject([
      {
        type: 'bulkMemberRoleChange',
        projectId: PROJECT,
        members: [
          { membershipId: 'm-bob', previousRoleId: 'role-member', newRoleId: 'role-admin' },
        ],
      },
    ])

    writes.length = 0
    await press('z')

    expect(writes).toEqual([{ method: 'PATCH', url: memberUrl, body: { roleId: 'role-member' } }])
    expect(stacks()).toMatchObject({ undoStack: [], redoStack: [{ type: 'bulkMemberRoleChange' }] })
  })
})
