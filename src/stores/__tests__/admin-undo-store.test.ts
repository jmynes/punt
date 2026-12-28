import { beforeEach, describe, expect, it } from 'vitest'
import {
  getUndoMembershipRevert,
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

    expect(getUndoMembershipRevert(action, promoted)).toEqual({ revertMemberships: firstChanges })
  })

  it('sends nothing when the promotion reported no changes', () => {
    const action: UserUndoAction = { type: 'userMakeAdmin', users: [user], timestamp: 1 }

    expect(getUndoMembershipRevert(action, user)).toEqual({})
  })

  it.each(['userRemoveAdmin', 'userDisable', 'userEnable'] as const)(
    'sends nothing when undoing %s',
    (type) => {
      const snapshot = { ...user, membershipChanges: firstChanges }
      const action: UserUndoAction = { type, users: [snapshot], timestamp: 1 }

      expect(getUndoMembershipRevert(action, snapshot)).toEqual({})
    },
  )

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
    expect(getUndoMembershipRevert(next, next.users[0])).toEqual({
      revertMemberships: secondChanges,
    })
    expect(getUndoMembershipRevert(next, next.users[1])).toEqual({})
  })
})
