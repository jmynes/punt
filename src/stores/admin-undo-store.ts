import { create } from 'zustand'

/**
 * Project memberships a promotion to system admin touched, as reported by
 * PATCH /api/admin/users/[username]. Sent back on undo so the server can
 * restore the user's previous memberships.
 */
export interface AdminMembershipChanges {
  /** IDs of memberships the promotion created */
  created: string[]
  /** Memberships the promotion raised to Admin, with the role they had before */
  promoted: Array<{ membershipId: string; previousRoleId: string }>
}

export interface UserSnapshot {
  id: string
  username: string
  name: string
  email: string
  isSystemAdmin: boolean
  isActive: boolean
  /** Only on `userMakeAdmin` actions */
  membershipChanges?: AdminMembershipChanges
}

export interface MemberRoleSnapshot {
  membershipId: string
  projectId: string
  targetUserId: string
  userName: string
  previousRoleId: string
  previousRoleName: string
  newRoleId: string
  newRoleName: string
}

export interface MemberSnapshot {
  membershipId: string
  projectId: string
  userId: string
  userName: string
  roleId: string
  roleName: string
}

export interface BulkMemberRoleSnapshot {
  membershipId: string
  userId: string
  userName: string
  previousRoleId: string
  previousRoleName: string
  newRoleId: string
  newRoleName: string
}

export interface UserUndoAction {
  type: 'userDisable' | 'userEnable' | 'userMakeAdmin' | 'userRemoveAdmin'
  users: UserSnapshot[]
  timestamp: number
}

/**
 * Extra PATCH fields for undoing a user action for one of its users.
 * Undoing "Make admin" sends back the membership changes the promotion
 * reported, so the server removes the memberships it created and restores the
 * roles it replaced. Every other undo (including "Remove admin") sends none.
 */
export function getUndoMembershipRevert(
  action: UserUndoAction,
  user: UserSnapshot,
): { revertMemberships?: AdminMembershipChanges } {
  if (action.type !== 'userMakeAdmin' || !user.membershipChanges) return {}
  return { revertMemberships: user.membershipChanges }
}

/**
 * The action to keep on the undo stack after a "Make admin" was redone: the
 * redo created new memberships, so each user carries the changes reported by
 * its own redo response (in the order of `action.users`).
 */
export function withRedoneMembershipChanges(
  action: UserUndoAction,
  membershipChanges: Array<AdminMembershipChanges | undefined>,
): UserUndoAction {
  return {
    ...action,
    users: action.users.map((user, index) => ({
      ...user,
      membershipChanges: membershipChanges[index],
    })),
  }
}

interface MemberRoleUndoAction {
  type: 'memberRoleChange'
  member: MemberRoleSnapshot
  timestamp: number
}

interface MemberAddUndoAction {
  type: 'memberAdd'
  projectId: string
  members: MemberSnapshot[]
  timestamp: number
}

interface MemberRemoveUndoAction {
  type: 'memberRemove'
  projectId: string
  members: MemberSnapshot[]
  timestamp: number
}

interface BulkMemberRoleUndoAction {
  type: 'bulkMemberRoleChange'
  projectId: string
  members: BulkMemberRoleSnapshot[]
  timestamp: number
}

export type AdminUndoAction =
  | UserUndoAction
  | MemberRoleUndoAction
  | MemberAddUndoAction
  | MemberRemoveUndoAction
  | BulkMemberRoleUndoAction

interface AdminUndoState {
  undoStack: AdminUndoAction[]
  redoStack: AdminUndoAction[]

  // Push a user status change action
  pushUserDisable: (users: UserSnapshot[]) => void
  pushUserEnable: (users: UserSnapshot[]) => void
  pushUserMakeAdmin: (users: UserSnapshot[]) => void
  pushUserRemoveAdmin: (users: UserSnapshot[]) => void
  pushMemberRoleChange: (member: MemberRoleSnapshot) => void
  pushMemberAdd: (projectId: string, members: MemberSnapshot[]) => void
  pushMemberRemove: (projectId: string, members: MemberSnapshot[]) => void
  pushBulkMemberRoleChange: (projectId: string, members: BulkMemberRoleSnapshot[]) => void

  // Undo the most recent action
  undo: () => AdminUndoAction | undefined

  // Redo the most recently undone action
  redo: () => AdminUndoAction | undefined

  // Swap an action on the undo stack for an updated copy (e.g. after a redo
  // returned new server data that the next undo needs)
  replaceUndoAction: (current: AdminUndoAction, next: AdminUndoAction) => void

  // Check if undo/redo is available
  canUndo: () => boolean
  canRedo: () => boolean

  // Clear all history
  clear: () => void
}

export const useAdminUndoStore = create<AdminUndoState>((set, get) => ({
  undoStack: [],
  redoStack: [],

  pushUserDisable: (users) => {
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          type: 'userDisable',
          users,
          timestamp: Date.now(),
        },
      ],
      redoStack: [],
    }))
  },

  pushUserEnable: (users) => {
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          type: 'userEnable',
          users,
          timestamp: Date.now(),
        },
      ],
      redoStack: [],
    }))
  },

  pushUserMakeAdmin: (users) => {
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          type: 'userMakeAdmin',
          users,
          timestamp: Date.now(),
        },
      ],
      redoStack: [],
    }))
  },

  pushUserRemoveAdmin: (users) => {
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          type: 'userRemoveAdmin',
          users,
          timestamp: Date.now(),
        },
      ],
      redoStack: [],
    }))
  },

  pushMemberRoleChange: (member) => {
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          type: 'memberRoleChange',
          member,
          timestamp: Date.now(),
        },
      ],
      redoStack: [],
    }))
  },

  pushMemberAdd: (projectId, members) => {
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          type: 'memberAdd',
          projectId,
          members,
          timestamp: Date.now(),
        },
      ],
      redoStack: [],
    }))
  },

  pushMemberRemove: (projectId, members) => {
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          type: 'memberRemove',
          projectId,
          members,
          timestamp: Date.now(),
        },
      ],
      redoStack: [],
    }))
  },

  pushBulkMemberRoleChange: (projectId, members) => {
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          type: 'bulkMemberRoleChange',
          projectId,
          members,
          timestamp: Date.now(),
        },
      ],
      redoStack: [],
    }))
  },

  undo: () => {
    const state = get()
    if (state.undoStack.length === 0) return undefined

    const action = state.undoStack[state.undoStack.length - 1]
    set({
      undoStack: state.undoStack.slice(0, -1),
      redoStack: [...state.redoStack, action],
    })
    return action
  },

  redo: () => {
    const state = get()
    if (state.redoStack.length === 0) return undefined

    const action = state.redoStack[state.redoStack.length - 1]
    set({
      redoStack: state.redoStack.slice(0, -1),
      undoStack: [...state.undoStack, action],
    })
    return action
  },

  replaceUndoAction: (current, next) => {
    set((state) =>
      state.undoStack.includes(current)
        ? { undoStack: state.undoStack.map((action) => (action === current ? next : action)) }
        : state,
    )
  },

  canUndo: () => get().undoStack.length > 0,
  canRedo: () => get().redoStack.length > 0,

  clear: () => set({ undoStack: [], redoStack: [] }),
}))

// Expose for debugging
if (typeof window !== 'undefined') {
  ;(window as Window & { adminUndoStore?: typeof useAdminUndoStore }).adminUndoStore =
    useAdminUndoStore
}
