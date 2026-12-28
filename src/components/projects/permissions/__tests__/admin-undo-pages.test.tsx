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
/** How the server answers a write; reads get empty lists. */
let answerWrite: (write: Write) => Response

function installServer() {
  writes = []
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
    return json([])
  })
}

type Page = 'members' | 'roles' | 'user' | 'users'

function renderPage(page: Page) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      {page === 'members' && <MembersTab projectId={PROJECT} projectKey="ONE" />}
      {page === 'roles' && <RolesTab projectId={PROJECT} projectKey="ONE" />}
      {page === 'user' && <UserProfilePage />}
      {page === 'users' && <UserList />}
    </QueryClientProvider>,
  )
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
  it('an undo the server refuses stays on the undo stack and is reported', async () => {
    useAdminUndoStore.getState().pushMemberRemove(PROJECT, [snapshot()])
    const entry = stacks().undoStack[0]
    answerWrite = () => json({ error: 'User is already a member of this project' }, 400)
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
    expect(showToast.error).toHaveBeenCalledWith(
      'Failed to undo: User is already a member of this project',
    )
    expect(showToast.success).not.toHaveBeenCalled()
  })

  it('a redo the server refuses stays on the redo stack', async () => {
    useAdminUndoStore.getState().pushMemberAdd(PROJECT, [snapshot()])
    renderPage(page)
    await pageReady(page)
    await press('z')
    expect(stacks().redoStack).toHaveLength(1)
    const entry = stacks().redoStack[0]
    writes.length = 0
    answerWrite = () => json({ error: 'User not found' }, 404)

    await press('y')

    expect(writes).toHaveLength(1)
    expect(stacks()).toEqual({ undoStack: [], redoStack: [entry] })
    expect(showToast.error).toHaveBeenCalledWith('Failed to redo: User not found')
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
  it('an undo the server refuses stays on the undo stack and is reported', async () => {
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
    answerWrite = () => json({ error: 'Invalid role for this project' }, 400)
    renderPage('user')
    await pageReady('user')

    await press('z')

    expect(stacks()).toEqual({ undoStack: [entry], redoStack: [] })
    expect(showToast.error).toHaveBeenCalledWith('Failed to undo: Invalid role for this project')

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
    answerWrite = () => json({ error: 'User is already a member of this project' }, 400)

    await press('z') // undo of the removal is refused

    expect(stacks().undoStack).toHaveLength(1)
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
      { method: 'PATCH', url: '/api/admin/users/ada', body: { isActive: true, skipReauth: true } },
    ])
    expect(stacks().undoStack).toEqual([memberEntry])
    expect(stacks().redoStack).toHaveLength(1)
  })

  it('keeps the key press from the app-wide ticket undo', async () => {
    renderPage('users')
    await pageReady('users')

    await press('z')
    await press('y')

    expect(appWideHandler).not.toHaveBeenCalled()
  })
})
