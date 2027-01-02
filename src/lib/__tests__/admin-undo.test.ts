import { beforeEach, describe, expect, it, vi } from 'vitest'
import { type AdminUndoScope, applyAdminAction, isActionInScope } from '@/lib/admin-undo'
import { apiFetch } from '@/lib/base-path'
import {
  type AdminUndoAction,
  type BulkMemberRoleSnapshot,
  type MemberSnapshot,
  useAdminUndoStore,
} from '@/stores/admin-undo-store'

vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))

const mockApiFetch = vi.mocked(apiFetch)

const member = (userId: string, projectId = 'p1'): MemberSnapshot => ({
  membershipId: `m-${userId}`,
  projectId,
  userId,
  userName: userId,
  roleId: 'role-member',
  roleName: 'Member',
})

const roleChange = (userId: string): BulkMemberRoleSnapshot => ({
  membershipId: `m-${userId}`,
  userId,
  userName: userId,
  previousRoleId: 'role-member',
  previousRoleName: 'Member',
  newRoleId: 'role-admin',
  newRoleName: 'Admin',
})

/** Build actions through the store, as the pages do. */
function action(push: (store: ReturnType<typeof useAdminUndoStore.getState>) => void) {
  useAdminUndoStore.getState().clear()
  push(useAdminUndoStore.getState())
  return useAdminUndoStore.getState().undoStack[0]
}

const userAction = () =>
  action((s) =>
    s.pushUserDisable([
      { id: 'ada', username: 'ada', name: 'Ada', email: '', isSystemAdmin: false, isActive: true },
    ]),
  )
const removeFrom = (projectId: string, ...userIds: string[]) =>
  action((s) =>
    s.pushMemberRemove(
      projectId,
      userIds.map((id) => member(id, projectId)),
    ),
  )
const addTo = (projectId: string, ...userIds: string[]) =>
  action((s) =>
    s.pushMemberAdd(
      projectId,
      userIds.map((id) => member(id, projectId)),
    ),
  )
const bulkRoles = (projectId: string, ...userIds: string[]) =>
  action((s) => s.pushBulkMemberRoleChange(projectId, userIds.map(roleChange)))
const singleRole = (projectId: string, userId: string) =>
  action((s) => s.pushMemberRoleChange({ ...roleChange(userId), projectId, targetUserId: userId }))

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

type Sent = { method: string; url: string; body: unknown; headers: Record<string, string> }
let sent: Sent[]

/** Answer each request with `answer`, recording what was sent. */
function server(answer: (request: Sent) => Response | Promise<Response>) {
  sent = []
  mockApiFetch.mockImplementation(async (input, init) => {
    const request = {
      method: init?.method ?? 'GET',
      url: String(input),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: init?.headers as Record<string, string>,
    }
    sent.push(request)
    return answer(request)
  })
}

const membersOf = (a: AdminUndoAction | null) =>
  a && 'members' in a ? a.members.map((m) => `${m.userId}:${m.membershipId}`) : null

beforeEach(() => {
  vi.clearAllMocks()
  server(() => json({}))
})

describe('isActionInScope', () => {
  const users: AdminUndoScope = { kind: 'users' }
  const p1: AdminUndoScope = { kind: 'project', projectId: 'p1' }
  const p2: AdminUndoScope = { kind: 'project', projectId: 'p2' }
  const ada: AdminUndoScope = { kind: 'user', userId: 'ada' }
  const bob: AdminUndoScope = { kind: 'user', userId: 'bob' }

  it.each([
    ['a user action', userAction, [users]],
    ['a removal of ada from p1', () => removeFrom('p1', 'ada'), [p1, ada]],
    ['an addition of ada to p2', () => addTo('p2', 'ada'), [p2, ada]],
    ['a removal of ada and bob from p1', () => removeFrom('p1', 'ada', 'bob'), [p1]],
    ['role changes of ada and bob in p1', () => bulkRoles('p1', 'ada', 'bob'), [p1]],
    ['a role change of bob in p1 (members tab)', () => bulkRoles('p1', 'bob'), [p1, bob]],
    ['a role change of bob in p2 (user page)', () => singleRole('p2', 'bob'), [p2, bob]],
    ['an action without members', () => bulkRoles('p1'), [p1]],
  ])('%s belongs to exactly the pages that can apply it', (_, build, expected) => {
    const built = build()
    const inScope = [users, p1, p2, ada, bob].filter((scope) => isActionInScope(built, scope))
    expect(inScope).toEqual(expected)
  })
})

describe('applyAdminAction: member actions', () => {
  it('undoing a removal adds each member back and records the new membership ids', async () => {
    server((request) =>
      json({ id: `new-${request.body && (request.body as { userId: string }).userId}` }),
    )
    const removal = removeFrom('p1', 'ada', 'bob')

    const outcome = await applyAdminAction(removal, 'undo', 'tab-9')

    expect(sent).toEqual([
      {
        method: 'POST',
        url: '/api/projects/p1/members',
        body: { userId: 'ada', roleId: 'role-member' },
        headers: { 'Content-Type': 'application/json', 'X-Tab-Id': 'tab-9' },
      },
      {
        method: 'POST',
        url: '/api/projects/p1/members',
        body: { userId: 'bob', roleId: 'role-member' },
        headers: { 'Content-Type': 'application/json', 'X-Tab-Id': 'tab-9' },
      },
    ])
    expect(membersOf(outcome.applied)).toEqual(['ada:new-ada', 'bob:new-bob'])
    expect(outcome.failed).toBeNull()
    expect(outcome.message).toBe('Restored 2 members (Ctrl+Y to redo)')
    expect(outcome.projectIds).toEqual(['p1'])
  })

  it('redoing a removal deletes the memberships by id', async () => {
    const outcome = await applyAdminAction(removeFrom('p1', 'ada'), 'redo', 'tab-9')

    expect(sent).toEqual([
      {
        method: 'DELETE',
        url: '/api/projects/p1/members/m-ada',
        body: undefined,
        headers: { 'Content-Type': 'application/json', 'X-Tab-Id': 'tab-9' },
      },
    ])
    expect(outcome.message).toBe('Removed 1 member (Ctrl+Z to undo)')
  })

  it('undoing an addition deletes, redoing it adds', async () => {
    const addition = addTo('p1', 'ada')

    const undone = await applyAdminAction(addition, 'undo', 'tab-9')
    const redone = await applyAdminAction(addition, 'redo', 'tab-9')

    expect(sent.map((r) => `${r.method} ${r.url}`)).toEqual([
      'DELETE /api/projects/p1/members/m-ada',
      'POST /api/projects/p1/members',
    ])
    expect(undone.message).toBe('Removed 1 member (Ctrl+Y to redo)')
    expect(redone.message).toBe('Added 1 member (Ctrl+Z to undo)')
  })

  it('splits an entry when only some members could be restored', async () => {
    server((request) =>
      (request.body as { userId: string }).userId === 'bob'
        ? json({ error: 'Internal server error' }, 500)
        : json({ id: 'new' }),
    )

    const outcome = await applyAdminAction(removeFrom('p1', 'ada', 'bob', 'cyd'), 'undo', 't')

    expect(membersOf(outcome.applied)).toEqual(['ada:new', 'cyd:new'])
    expect(membersOf(outcome.failed)).toEqual(['bob:m-bob'])
    expect(outcome.removed).toBeNull()
    expect(outcome.message).toBe('Failed to undo for 1 of 3 members: Internal server error')
  })

  it('keeps the entry whole when every request fails', async () => {
    server(() => json({ error: 'Service unavailable' }, 503))
    const removal = removeFrom('p1', 'ada', 'bob')

    const outcome = await applyAdminAction(removal, 'redo', 't')

    expect(outcome.applied).toBeNull()
    expect(outcome.failed).toEqual(removal)
    expect(outcome.message).toBe('Failed to redo for 2 of 2 members: Service unavailable')
  })

  it('restores and re-applies roles in bulk, splitting on a partial failure', async () => {
    server((request) =>
      request.url.endsWith('/m-bob') ? json({ error: 'Bad gateway' }, 502) : json({}),
    )
    const roles = bulkRoles('p1', 'ada', 'bob')

    const undone = await applyAdminAction(roles, 'undo', 't')

    expect(sent.map((r) => [r.method, r.url, r.body])).toEqual([
      ['PATCH', '/api/projects/p1/members/m-ada', { roleId: 'role-member' }],
      ['PATCH', '/api/projects/p1/members/m-bob', { roleId: 'role-member' }],
    ])
    expect(membersOf(undone.applied)).toEqual(['ada:m-ada'])
    expect(membersOf(undone.failed)).toEqual(['bob:m-bob'])
    expect(undone.message).toBe('Failed to undo for 1 of 2 members: Bad gateway')

    server(() => json({}))
    const redone = await applyAdminAction(roles, 'redo', 't')
    expect(sent.map((r) => r.body)).toEqual([{ roleId: 'role-admin' }, { roleId: 'role-admin' }])
    expect(redone.message).toBe('Updated roles for 2 members (Ctrl+Z to undo)')
    expect(redone.applied).toEqual(roles)
  })

  it('reverts and re-applies a single role change', async () => {
    const change = singleRole('p2', 'bob')

    const undone = await applyAdminAction(change, 'undo', 't')
    const redone = await applyAdminAction(change, 'redo', 't')

    expect(sent.map((r) => [r.method, r.url, r.body])).toEqual([
      ['PATCH', '/api/projects/p2/members/m-bob', { roleId: 'role-member' }],
      ['PATCH', '/api/projects/p2/members/m-bob', { roleId: 'role-admin' }],
    ])
    expect(undone).toMatchObject({ applied: change, failed: null, projectIds: ['p2'] })
    expect(undone.message).toBe('Role reverted to Member (Ctrl+Y to redo)')
    expect(redone.message).toBe('Role updated to Admin (Ctrl+Z to undo)')
  })

  it('reports a single role change the server could not apply', async () => {
    server(() => json({ error: 'Internal server error' }, 500))
    const change = singleRole('p2', 'bob')

    const outcome = await applyAdminAction(change, 'undo', 't')

    expect(outcome).toMatchObject({ applied: null, failed: change, removed: null })
    expect(outcome.message).toBe('Failed to undo: Internal server error')
  })

  it('counts a network error and an answer that is not JSON as failures', async () => {
    mockApiFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const offline = await applyAdminAction(removeFrom('p1', 'ada'), 'undo', 't')
    expect(offline.message).toBe('Failed to undo: could not reach the server')
    expect(offline.applied).toBeNull()

    mockApiFetch.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }))
    const gateway = await applyAdminAction(removeFrom('p1', 'ada'), 'undo', 't')
    expect(gateway.message).toBe('Failed to undo: Request failed (502)')
  })

  it('keeps the old membership id when the server does not return a new one', async () => {
    server(() => json({}))

    const outcome = await applyAdminAction(removeFrom('p1', 'ada'), 'undo', 't')

    expect(membersOf(outcome.applied)).toEqual(['ada:m-ada'])
  })
})

/**
 * A failure is either worth a retry or final. Final: the server understood
 * the request and refused it (the target is gone, is already in that state,
 * the change is not allowed), which it will do again. Such a part is reported
 * as `removed` so the entry does not stay on its stack and block older ones.
 */
describe('applyAdminAction: which failures can be retried', () => {
  it.each([
    [400, 'Cannot add disabled user to project'],
    [403, 'Forbidden: Missing permission'],
    [404, 'Member not found'],
    [409, 'Conflict'],
    [422, 'Unprocessable'],
  ])('%i: the action is no longer applicable and is removed', async (status, error) => {
    server(() => json({ error }, status))
    const removal = removeFrom('p1', 'ada')

    const outcome = await applyAdminAction(removal, 'undo', 't')

    expect(outcome).toMatchObject({ applied: null, failed: null, removed: removal })
    expect(outcome.message).toBe(
      `This action could not be undone and was removed from history: ${error}`,
    )
  })

  it.each([
    [401, 'Unauthorized'],
    [429, 'Too many requests. Please try again in 1 minute.'],
    [500, 'Internal server error'],
    [503, 'Service unavailable'],
  ])('%i: the action is kept for a retry', async (status, error) => {
    server(() => json({ error }, status))
    const removal = removeFrom('p1', 'ada')

    const outcome = await applyAdminAction(removal, 'undo', 't')

    expect(outcome).toMatchObject({ applied: null, failed: removal, removed: null })
    expect(outcome.message).toBe(`Failed to undo: ${error}`)
  })

  it('a network error: the action is kept for a retry', async () => {
    mockApiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    const removal = removeFrom('p1', 'ada')

    const outcome = await applyAdminAction(removal, 'redo', 't')

    expect(outcome).toMatchObject({ applied: null, failed: removal, removed: null })
    expect(outcome.message).toBe('Failed to redo: could not reach the server')
  })

  it('says "redone" for a redo', async () => {
    server(() => json({ error: 'Member not found' }, 404))

    const outcome = await applyAdminAction(removeFrom('p1', 'ada'), 'redo', 't')

    expect(outcome.message).toBe(
      'This action could not be redone and was removed from history: Member not found',
    )
  })

  it('sorts the members of a bulk entry into applied, kept and removed', async () => {
    server((request) => {
      const { userId } = request.body as { userId: string }
      if (userId === 'bob') return json({ error: 'User not found' }, 404)
      if (userId === 'cyd') return json({ error: 'Internal server error' }, 500)
      if (userId === 'dee') return json({ error: 'Cannot add disabled user to project' }, 400)
      return json({ id: 'new' })
    })

    const outcome = await applyAdminAction(
      removeFrom('p1', 'ada', 'bob', 'cyd', 'dee'),
      'undo',
      't',
    )

    expect(membersOf(outcome.applied)).toEqual(['ada:new'])
    expect(membersOf(outcome.failed)).toEqual(['cyd:m-cyd'])
    expect(membersOf(outcome.removed)).toEqual(['bob:m-bob', 'dee:m-dee'])
    expect(outcome.message).toBe(
      '2 of 4 members could not be undone and were removed from history: User not found',
    )
  })

  it('removes the members of a bulk role change whose membership is gone', async () => {
    server((request) =>
      request.url.endsWith('/m-bob') ? json({ error: 'Member not found' }, 404) : json({}),
    )

    const outcome = await applyAdminAction(bulkRoles('p1', 'ada', 'bob'), 'undo', 't')

    expect(membersOf(outcome.applied)).toEqual(['ada:m-ada'])
    expect(outcome.failed).toBeNull()
    expect(membersOf(outcome.removed)).toEqual(['bob:m-bob'])
    expect(outcome.message).toBe(
      '1 of 2 members could not be undone and was removed from history: Member not found',
    )
  })

  it('removes a single role change the server refuses', async () => {
    server(() => json({ error: 'Invalid role for this project' }, 400))
    const change = singleRole('p2', 'bob')

    const outcome = await applyAdminAction(change, 'undo', 't')

    expect(outcome).toMatchObject({ applied: null, failed: null, removed: change })
  })

  it('sorts the users of a user entry the same way', async () => {
    const users = ['ada', 'bob', 'cyd'].map((id) => ({
      id,
      username: id,
      name: id,
      email: '',
      isSystemAdmin: false,
      isActive: true,
    }))
    const disable = action((s) => s.pushUserDisable(users))
    server((request) => {
      if (request.url.endsWith('/bob')) return json({ error: 'User not found' }, 404)
      if (request.url.endsWith('/cyd')) return json({ error: 'Unauthorized' }, 401)
      return json({})
    })

    const outcome = await applyAdminAction(disable, 'undo', 't')

    const names = (a: AdminUndoAction | null) => (a && 'users' in a ? a.users.map((u) => u.id) : a)
    expect(names(outcome.applied)).toEqual(['ada'])
    expect(names(outcome.failed)).toEqual(['cyd'])
    expect(names(outcome.removed)).toEqual(['bob'])
    expect(outcome.message).toBe(
      '1 of 3 users could not be undone and was removed from history: User not found',
    )
  })
})

// The admin user route asks for the password to be confirmed with a 400
// (`reauthRequired` in the body). By its status alone that would be a refusal
// that drops the entry: it must be kept, and the caller told to ask.
describe('applyAdminAction: a request that waits for the password confirmation', () => {
  const askForPassword = () =>
    json({ error: 'Password is required to confirm this action', reauthRequired: true }, 400)

  it.each(['undo', 'redo'] as const)('%s: the action is kept, not removed', async (direction) => {
    server(() => askForPassword())
    const disable = userAction()

    const outcome = await applyAdminAction(disable, direction, 't')

    expect(outcome).toMatchObject({
      applied: null,
      failed: disable,
      removed: null,
      reauthRequired: true,
      // Nothing to report: the page asks for the password instead
      message: null,
    })
  })

  it('sends no credentials and nothing that claims the confirmation can be skipped', async () => {
    server(() => json({}))

    await applyAdminAction(userAction(), 'undo', 't')

    expect(sent.map((request) => request.body)).toEqual([{ isActive: true }])
  })

  it('a 400 without the flag is still a refusal', async () => {
    server(() => json({ error: 'Password is required to confirm this action' }, 400))
    const disable = userAction()

    const outcome = await applyAdminAction(disable, 'undo', 't')

    expect(outcome).toMatchObject({ failed: null, removed: disable, reauthRequired: false })
  })

  it('keeps the users that wait apart from those the server refused for good', async () => {
    const users = ['ada', 'bob', 'cyd', 'dee'].map((id) => ({
      id,
      username: id,
      name: id,
      email: '',
      isSystemAdmin: false,
      isActive: true,
    }))
    const disable = action((s) => s.pushUserDisable(users))
    server((request) => {
      if (request.url.endsWith('/bob')) return askForPassword()
      if (request.url.endsWith('/cyd')) return json({ error: 'User not found' }, 404)
      if (request.url.endsWith('/dee')) return askForPassword()
      return json({})
    })

    const outcome = await applyAdminAction(disable, 'undo', 't')

    const names = (a: AdminUndoAction | null) => (a && 'users' in a ? a.users.map((u) => u.id) : a)
    expect(names(outcome.applied)).toEqual(['ada'])
    expect(names(outcome.failed)).toEqual(['bob', 'dee'])
    expect(names(outcome.removed)).toEqual(['cyd'])
    expect(outcome.reauthRequired).toBe(true)
    expect(outcome.message).toBe(
      '1 of 4 users could not be undone and was removed from history: User not found',
    )
  })

  it('is false for everything else', async () => {
    server(() => json({ error: 'Invalid password' }, 401))

    const outcome = await applyAdminAction(userAction(), 'undo', 't')

    expect(outcome.reauthRequired).toBe(false)
    expect(outcome.message).toBe('Failed to undo: Invalid password')
  })
})
