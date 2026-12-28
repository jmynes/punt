import { beforeEach, describe, expect, it } from 'vitest'
import {
  getUndoMembershipOptions,
  splitUserAction,
  type UserSnapshot,
  type UserUndoAction,
  useAdminUndoStore,
  withRedoneMembershipChanges,
} from '../admin-undo-store'

const user: UserSnapshot = {
  id: 'u1',
  username: 'ada',
  name: 'Ada',
  email: 'ada@example.com',
  isSystemAdmin: false,
  isActive: true,
}

describe('admin undo store', () => {
  beforeEach(() => {
    useAdminUndoStore.getState().clear()
  })

  it('keeps the membership changes recorded with a "make admin" action', () => {
    const membershipChanges = {
      created: ['m1'],
      promoted: [{ membershipId: 'm2', previousRoleId: 'role-member' }],
    }
    useAdminUndoStore.getState().pushUserMakeAdmin([{ ...user, membershipChanges }])

    const action = useAdminUndoStore.getState().undo()

    expect(action?.type).toBe('userMakeAdmin')
    expect(action && 'users' in action && action.users[0].membershipChanges).toEqual(
      membershipChanges,
    )
  })

  it('moves an action between the undo and redo stacks', () => {
    useAdminUndoStore.getState().pushUserMakeAdmin([user])

    const undone = useAdminUndoStore.getState().undo()
    expect(useAdminUndoStore.getState().canUndo()).toBe(false)
    expect(useAdminUndoStore.getState().canRedo()).toBe(true)

    const redone = useAdminUndoStore.getState().redo()
    expect(redone).toBe(undone)
    expect(useAdminUndoStore.getState().canUndo()).toBe(true)
  })

  it('replaceUndoAction swaps a redone action for a copy with fresh server data', () => {
    useAdminUndoStore.getState().pushUserDisable([user])
    useAdminUndoStore
      .getState()
      .pushUserMakeAdmin([{ ...user, membershipChanges: { created: ['old'], promoted: [] } }])
    useAdminUndoStore.getState().undo()
    const redone = useAdminUndoStore.getState().redo()
    if (redone?.type !== 'userMakeAdmin') throw new Error('expected a make-admin action')

    useAdminUndoStore.getState().replaceUndoAction(redone, {
      ...redone,
      users: [{ ...user, membershipChanges: { created: ['new'], promoted: [] } }],
    })

    const { undoStack, redoStack } = useAdminUndoStore.getState()
    expect(undoStack).toHaveLength(2)
    expect(undoStack[0].type).toBe('userDisable')
    expect(redoStack).toHaveLength(0)
    const top = useAdminUndoStore.getState().undo()
    expect(top && 'users' in top && top.users[0].membershipChanges?.created).toEqual(['new'])
  })

  it('replaceUndoAction leaves the stack alone when the action is not on it', () => {
    useAdminUndoStore.getState().pushUserDisable([user])
    const before = useAdminUndoStore.getState().undoStack

    useAdminUndoStore
      .getState()
      .replaceUndoAction(
        { type: 'userEnable', users: [user], timestamp: 1 },
        { type: 'userEnable', users: [], timestamp: 2 },
      )

    expect(useAdminUndoStore.getState().undoStack).toEqual(before)
  })
})

describe('undo of "Make admin"', () => {
  const firstChanges = {
    created: ['membership-created-1'],
    promoted: [{ membershipId: 'membership-2', previousRoleId: 'role-member' }],
  }
  const secondChanges = { created: ['membership-created-9'], promoted: [] }

  it('sends back the membership changes the promotion reported', () => {
    const promoted = { ...user, membershipChanges: firstChanges }
    const action: UserUndoAction = { type: 'userMakeAdmin', users: [promoted], timestamp: 1 }

    expect(getUndoMembershipOptions(action, promoted)).toEqual({ revertMemberships: firstChanges })
  })

  it('sends nothing when the promotion reported no changes', () => {
    const action: UserUndoAction = { type: 'userMakeAdmin', users: [user], timestamp: 1 }

    expect(getUndoMembershipOptions(action, user)).toEqual({})
  })

  it.each(['userDisable', 'userEnable'] as const)('sends nothing when undoing %s', (type) => {
    const snapshot = { ...user, membershipChanges: firstChanges }
    const action: UserUndoAction = { type, users: [snapshot], timestamp: 1 }

    expect(getUndoMembershipOptions(action, snapshot)).toEqual({})
  })

  it('asks to keep the memberships as they are when undoing "Remove admin"', () => {
    const action: UserUndoAction = { type: 'userRemoveAdmin', users: [user], timestamp: 1 }

    // Restoring the flag must not add the user back to every project
    expect(getUndoMembershipOptions(action, user)).toEqual({ keepMemberships: true })
  })

  it('after a redo, the next undo reverts the memberships the redo created', () => {
    const other = { ...user, id: 'u2', username: 'grace' }
    useAdminUndoStore
      .getState()
      .pushUserMakeAdmin([{ ...user, membershipChanges: firstChanges }, other])
    useAdminUndoStore.getState().undo()
    const redone = useAdminUndoStore.getState().redo()
    if (redone?.type !== 'userMakeAdmin') throw new Error('expected a make-admin action')

    // One response per user, in order; the second reported nothing
    useAdminUndoStore
      .getState()
      .replaceUndoAction(redone, withRedoneMembershipChanges(redone, [secondChanges, undefined]))

    const next = useAdminUndoStore.getState().undo()
    if (next?.type !== 'userMakeAdmin') throw new Error('expected a make-admin action')
    expect(getUndoMembershipOptions(next, next.users[0])).toEqual({
      revertMemberships: secondChanges,
    })
    expect(getUndoMembershipOptions(next, next.users[1])).toEqual({})
  })
})

describe('an undo or redo that failed', () => {
  const grace = { ...user, id: 'u2', username: 'grace' }

  beforeEach(() => {
    useAdminUndoStore.getState().clear()
  })

  it('restoreFailedUndo puts the entry back on top of the undo stack', () => {
    useAdminUndoStore.getState().pushUserDisable([grace])
    useAdminUndoStore.getState().pushUserMakeAdmin([user])
    const undone = useAdminUndoStore.getState().undo()
    if (!undone) throw new Error('expected an action')

    useAdminUndoStore.getState().restoreFailedUndo(undone, null, undone)

    const { undoStack, redoStack } = useAdminUndoStore.getState()
    expect(undoStack.map((action) => action.type)).toEqual(['userDisable', 'userMakeAdmin'])
    expect(undoStack[1]).toBe(undone)
    expect(redoStack).toHaveLength(0)
  })

  it('restoreFailedUndo keeps the applied part on the redo stack', () => {
    useAdminUndoStore.getState().pushUserDisable([user, grace])
    const undone = useAdminUndoStore.getState().undo()
    if (undone?.type !== 'userDisable') throw new Error('expected a disable action')
    const { applied, failed } = splitUserAction(undone, new Set(['u2']))
    if (!failed) throw new Error('expected a failed part')

    useAdminUndoStore.getState().restoreFailedUndo(undone, applied, failed)

    const { undoStack, redoStack } = useAdminUndoStore.getState()
    expect(undoStack).toEqual([{ ...undone, users: [grace] }])
    expect(redoStack).toEqual([{ ...undone, users: [user] }])
  })

  it('restoreFailedRedo puts the entry back on top of the redo stack', () => {
    useAdminUndoStore.getState().pushUserDisable([grace])
    useAdminUndoStore.getState().pushUserMakeAdmin([user])
    useAdminUndoStore.getState().undo()
    useAdminUndoStore.getState().undo()
    const redone = useAdminUndoStore.getState().redo()
    if (!redone) throw new Error('expected an action')

    useAdminUndoStore.getState().restoreFailedRedo(redone, null, redone)

    const { undoStack, redoStack } = useAdminUndoStore.getState()
    expect(undoStack).toHaveLength(0)
    expect(redoStack.map((action) => action.type)).toEqual(['userMakeAdmin', 'userDisable'])
    expect(redoStack[1]).toBe(redone)
  })

  it('does nothing when the entry is no longer where undo() or redo() put it', () => {
    useAdminUndoStore.getState().pushUserDisable([user])
    const entry = useAdminUndoStore.getState().undoStack[0]

    // Never undone, so it is not on the redo stack: restoring would duplicate it
    useAdminUndoStore.getState().restoreFailedUndo(entry, null, entry)
    expect(useAdminUndoStore.getState().undoStack).toEqual([entry])
    expect(useAdminUndoStore.getState().redoStack).toHaveLength(0)

    useAdminUndoStore.getState().undo()
    // Never redone, so it is not on the undo stack
    useAdminUndoStore.getState().restoreFailedRedo(entry, null, entry)
    expect(useAdminUndoStore.getState().undoStack).toHaveLength(0)
    expect(useAdminUndoStore.getState().redoStack).toEqual([entry])
  })
})

describe('splitUserAction', () => {
  const grace = { ...user, id: 'u2', username: 'grace' }
  const action: UserUndoAction = { type: 'userEnable', users: [user, grace], timestamp: 7 }

  it('returns the action itself as applied when nothing failed', () => {
    expect(splitUserAction(action, new Set())).toEqual({ applied: action, failed: null })
    expect(splitUserAction(action, new Set()).applied).toBe(action)
  })

  it('returns the action itself as failed when everything failed', () => {
    const result = splitUserAction(action, new Set(['u1', 'u2']))
    expect(result.applied).toBeNull()
    expect(result.failed).toBe(action)
  })

  it('splits the users and keeps type and timestamp on both parts', () => {
    expect(splitUserAction(action, new Set(['u1']))).toEqual({
      applied: { type: 'userEnable', users: [grace], timestamp: 7 },
      failed: { type: 'userEnable', users: [user], timestamp: 7 },
    })
  })
})
