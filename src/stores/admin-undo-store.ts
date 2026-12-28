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
 * Extra PATCH fields for undoing a user action for one of its users, so the
 * undo leaves the project memberships as they were before the action:
 *
 * - Undoing "Make admin" sends back the membership changes the promotion
 *   reported, so the server removes the memberships it created and restores
 *   the roles it replaced.
 * - Undoing "Remove admin" asks the server to keep the memberships as they
 *   are. Removing admin did not touch them, so restoring the flag must not run
 *   the add-to-every-project side effect of a promotion.
 * - Every other undo sends none.
 */
export function getUndoMembershipOptions(
  action: UserUndoAction,
  user: UserSnapshot,
): { revertMemberships?: AdminMembershipChanges; keepMemberships?: true } {
  if (action.type === 'userRemoveAdmin') return { keepMemberships: true }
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

/**
 * Split a user action by the outcome of its per-user requests, so an undo or
 * redo that only partly succeeded neither loses nor repeats a user.
 *
 * @param action - The action that was being undone or redone
 * @param failedUserIds - IDs of the users whose request failed
 * @returns `applied` (users that succeeded) and `failed` (the rest); each is
 *   null when it would hold no users, and the action itself when it holds all
 */
export function splitUserAction(
  action: UserUndoAction,
  failedUserIds: ReadonlySet<string>,
): { applied: UserUndoAction | null; failed: UserUndoAction | null } {
  const failedUsers = action.users.filter((user) => failedUserIds.has(user.id))
  if (failedUsers.length === 0) return { applied: action, failed: null }
  if (failedUsers.length === action.users.length) return { applied: null, failed: action }
  return {
    applied: { ...action, users: action.users.filter((user) => !failedUserIds.has(user.id)) },
    failed: { ...action, users: failedUsers },
  }
}

export interface MemberRoleUndoAction {
  type: 'memberRoleChange'
  member: MemberRoleSnapshot
  timestamp: number
}

export interface MemberAddUndoAction {
  type: 'memberAdd'
  projectId: string
  members: MemberSnapshot[]
  timestamp: number
}

export interface MemberRemoveUndoAction {
  type: 'memberRemove'
  projectId: string
  members: MemberSnapshot[]
  timestamp: number
}

export interface BulkMemberRoleUndoAction {
  type: 'bulkMemberRoleChange'
  projectId: string
  members: BulkMemberRoleSnapshot[]
  timestamp: number
}

/** A project membership action (the Members and Roles tabs, the user page) */
export type MemberUndoAction =
  MemberRoleUndoAction | MemberAddUndoAction | MemberRemoveUndoAction | BulkMemberRoleUndoAction

export type AdminUndoAction = UserUndoAction | MemberUndoAction

export function isUserAction(action: AdminUndoAction): action is UserUndoAction {
  return 'users' in action
}

/** The project a member action belongs to; null for a user action. */
export function getActionProjectId(action: AdminUndoAction): string | null {
  switch (action.type) {
    case 'memberRoleChange':
      return action.member.projectId
    case 'memberAdd':
    case 'memberRemove':
    case 'bulkMemberRoleChange':
      return action.projectId
    default:
      return null
  }
}

/**
 * `action` without what concerns one user: that user's part of a user entry
 * or of a member entry. Null when nothing is left, and the action itself when
 * it does not concern the user.
 */
function withoutUser(action: AdminUndoAction, userId: string): AdminUndoAction | null {
  if (action.type === 'memberRoleChange') {
    return action.member.targetUserId === userId ? null : action
  }
  if (isUserAction(action)) {
    const users = action.users.filter((user) => user.id !== userId)
    if (users.length === action.users.length) return action
    return users.length > 0 ? { ...action, users } : null
  }
  const members = action.members.filter((member) => member.userId !== userId)
  if (members.length === action.members.length) return action
  return members.length > 0 ? ({ ...action, members } as MemberUndoAction) : null
}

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

  // The stacks are shared by several pages (Users, a project's Members and
  // Roles tabs, a user's page), and a page can only apply some of the
  // entries. takeUndo() moves the most recent entry that `matches` to the
  // redo stack and returns it; entries that do not match stay where they are,
  // for the page that can apply them. takeRedo() is the same the other way.
  takeUndo: (matches: (action: AdminUndoAction) => boolean) => AdminUndoAction | undefined
  takeRedo: (matches: (action: AdminUndoAction) => boolean) => AdminUndoAction | undefined

  // Swap an action on the undo stack for an updated copy (e.g. after a redo
  // returned new server data that the next undo needs)
  replaceUndoAction: (current: AdminUndoAction, next: AdminUndoAction) => void

  // The same on whichever stack holds the action
  replaceAction: (current: AdminUndoAction, next: AdminUndoAction) => void

  // Settle an undo() that could not be applied, or only partly. `action` is
  // the entry undo() just moved to the redo stack: `failed` (the part that was
  // not applied) goes back on the undo stack so it can be retried, and
  // `applied` (null when nothing was) takes the entry's place on the redo stack.
  restoreFailedUndo: (
    action: AdminUndoAction,
    applied: AdminUndoAction | null,
    failed: AdminUndoAction,
  ) => void

  // The same for a redo(): `failed` goes back on the redo stack and `applied`
  // takes the entry's place on the undo stack.
  restoreFailedRedo: (
    action: AdminUndoAction,
    applied: AdminUndoAction | null,
    failed: AdminUndoAction,
  ) => void

  // Drop an entry from whichever stack holds it (it can no longer be applied)
  removeAction: (action: AdminUndoAction) => void

  // Check if undo/redo is available
  canUndo: () => boolean
  canRedo: () => boolean

  // Drop the member actions of projects that are gone (deleted, or the user
  // lost access): `isGone` is asked with each action's project id
  removeProjectActions: (isGone: (projectId: string) => boolean) => void

  // Drop what concerns one user (the user was deleted) from both stacks: the
  // user's own entries, and the user's part of bulk entries. Everything
  // else stays: the stacks are shared with pages about other users
  removeUserActions: (userId: string) => void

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

  undo: () => get().takeUndo(() => true),

  redo: () => get().takeRedo(() => true),

  takeUndo: (matches) => {
    const state = get()
    const index = state.undoStack.map(matches).lastIndexOf(true)
    if (index === -1) return undefined

    const action = state.undoStack[index]
    set({
      undoStack: state.undoStack.filter((_, i) => i !== index),
      redoStack: [...state.redoStack, action],
    })
    return action
  },

  takeRedo: (matches) => {
    const state = get()
    const index = state.redoStack.map(matches).lastIndexOf(true)
    if (index === -1) return undefined

    const action = state.redoStack[index]
    set({
      redoStack: state.redoStack.filter((_, i) => i !== index),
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

  replaceAction: (current, next) => {
    const swap = (stack: AdminUndoAction[]) =>
      stack.map((action) => (action === current ? next : action))
    set((state) => {
      if (state.undoStack.includes(current)) return { undoStack: swap(state.undoStack) }
      if (state.redoStack.includes(current)) return { redoStack: swap(state.redoStack) }
      return state
    })
  },

  restoreFailedUndo: (action, applied, failed) => {
    set((state) =>
      state.redoStack.includes(action)
        ? {
            redoStack: state.redoStack.flatMap((entry) =>
              entry === action ? (applied ? [applied] : []) : [entry],
            ),
            undoStack: [...state.undoStack, failed],
          }
        : state,
    )
  },

  restoreFailedRedo: (action, applied, failed) => {
    set((state) =>
      state.undoStack.includes(action)
        ? {
            undoStack: state.undoStack.flatMap((entry) =>
              entry === action ? (applied ? [applied] : []) : [entry],
            ),
            redoStack: [...state.redoStack, failed],
          }
        : state,
    )
  },

  removeAction: (action) => {
    set((state) =>
      state.undoStack.includes(action) || state.redoStack.includes(action)
        ? {
            undoStack: state.undoStack.filter((entry) => entry !== action),
            redoStack: state.redoStack.filter((entry) => entry !== action),
          }
        : state,
    )
  },

  canUndo: () => get().undoStack.length > 0,
  canRedo: () => get().redoStack.length > 0,

  removeProjectActions: (isGone) => {
    const keep = (action: AdminUndoAction) => {
      const projectId = getActionProjectId(action)
      return projectId === null || !isGone(projectId)
    }
    set((state) =>
      state.undoStack.every(keep) && state.redoStack.every(keep)
        ? state
        : { undoStack: state.undoStack.filter(keep), redoStack: state.redoStack.filter(keep) },
    )
  },

  removeUserActions: (userId) => {
    const strip = (stack: AdminUndoAction[]) =>
      stack.flatMap((action) => withoutUser(action, userId) ?? [])
    const concerns = (action: AdminUndoAction) => withoutUser(action, userId) !== action
    set((state) =>
      state.undoStack.some(concerns) || state.redoStack.some(concerns)
        ? { undoStack: strip(state.undoStack), redoStack: strip(state.redoStack) }
        : state,
    )
  },

  clear: () => set({ undoStack: [], redoStack: [] }),
}))

// Expose for debugging
if (typeof window !== 'undefined') {
  ;(window as Window & { adminUndoStore?: typeof useAdminUndoStore }).adminUndoStore =
    useAdminUndoStore
}
