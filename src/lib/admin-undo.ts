/**
 * Undo and redo of admin actions: which page may apply which entry of the
 * shared admin undo stacks, and the requests that apply one.
 *
 * The stacks (`admin-undo-store`) are shared by the admin Users page, every
 * project's Members and Roles tabs and every user's page. Each page states
 * its scope, and Ctrl+Z / Ctrl+Y on that page applies the most recent entry
 * in that scope (see `useAdminUndo`). An entry out of scope is never taken:
 * it stays on its stack for the page that can apply it.
 *
 * Applying never throws. A request that fails is reported in the outcome and
 * its part of the entry stays undone (or not redone), so nothing is shown as
 * done that was not. A failure is one of two kinds (see `isFinalFailure`):
 * one that may pass on a retry, whose part of the entry is kept (`failed`),
 * and one that will not, whose part is dropped from the history (`removed`).
 */

import { apiFetch } from '@/lib/base-path'
import { type DataProvider, getDataProvider, type MembershipResult } from '@/lib/data-provider'
import { serverMessage, statusOfError } from '@/lib/http-error'
import { isReauthRequired } from '@/lib/reauth-client'
import {
  type AdminMembershipChanges,
  type AdminUndoAction,
  getActionProjectId,
  getUndoMembershipOptions,
  isUserAction,
  type MemberUndoAction,
  splitUserAction,
  type UserUndoAction,
  withRedoneMembershipChanges,
} from '@/stores/admin-undo-store'

export type AdminUndoDirection = 'undo' | 'redo'

/** What a page can undo and redo. */
export type AdminUndoScope =
  /** Admin > Users: enable/disable, make/remove admin */
  | { kind: 'users' }
  /** A project's Members and Roles tabs: memberships of that project */
  | { kind: 'project'; projectId: string }
  /** A user's page: memberships of that user, in any project */
  | { kind: 'user'; userId: string }

/** Ids of the users whose membership a member action changes. */
function memberUserIds(action: MemberUndoAction): string[] {
  return action.type === 'memberRoleChange'
    ? [action.member.targetUserId]
    : action.members.map((member) => member.userId)
}

/** True when a page with `scope` can apply `action`. */
export function isActionInScope(action: AdminUndoAction, scope: AdminUndoScope): boolean {
  if (isUserAction(action)) return scope.kind === 'users'
  if (scope.kind === 'project') return getActionProjectId(action) === scope.projectId
  if (scope.kind === 'user') {
    const userIds = memberUserIds(action)
    return userIds.length > 0 && userIds.every((userId) => userId === scope.userId)
  }
  return false
}

export interface AdminUndoOutcome {
  /** The part of the action that was applied, with what the server returned; null when nothing was */
  applied: AdminUndoAction | null
  /** The part that was not applied and is kept for a retry; null when there is none */
  failed: AdminUndoAction | null
  /**
   * The part that can no longer be applied (the server refused it) and must
   * leave the history; null when there is none
   */
  removed: AdminUndoAction | null
  /**
   * Toast for the result: a success message, or the first error with how much
   * failed. Null when the only thing in the way is a password confirmation.
   */
  message: string | null
  /**
   * True when the server refused (part of) the action until the admin's
   * password has been confirmed (see `@/lib/reauth-client`). That part is in
   * `failed`, never in `removed`: the entry is kept and applied once the
   * password has been confirmed. It is not an error.
   */
  reauthRequired: boolean
  /** Project ids whose member lists changed */
  projectIds: string[]
}

type RequestResult =
  | { ok: true; data: Record<string, unknown> | null }
  | {
      ok: false
      error: string
      /** True when sending the same request again would be refused again */
      final: boolean
      /** Refused only because the password has to be confirmed first; never final */
      reauthRequired: boolean
    }

/**
 * True when a response status means the action is no longer applicable: the
 * server understood the request and refused it, because the target is gone
 * (404), is already in that state or cannot take it (400, 409), or the
 * change is not allowed (403). It will answer the same next time, so the
 * entry is dropped: kept on top of its stack, it would block every older
 * entry of its scope until the page is reloaded.
 *
 * Not final, and kept for a retry: no answer at all (network error), a server
 * fault (5xx), a session that has to be renewed (401) and a rate limit (429).
 *
 * One 400 is not final either, and `send` checks for it apart from the
 * status: the answer that asks for the admin's password to be confirmed
 * (`reauthRequired` in the body). The same request passes once it has been.
 */
export function isFinalFailure(status: number): boolean {
  return status >= 400 && status < 500 && status !== 401 && status !== 429
}

/**
 * Send one request and report the outcome instead of throwing: a rejected
 * request (4xx/5xx) and a network error both count as a failure.
 */
async function send(
  url: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  tabId: string,
  body?: Record<string, unknown>,
): Promise<RequestResult> {
  let response: Response
  try {
    response = await apiFetch(url, {
      method,
      headers: {
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        'X-Tab-Id': tabId,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
  } catch {
    return {
      ok: false,
      error: 'could not reach the server',
      final: false,
      reauthRequired: false,
    }
  }

  const data = await response.json().catch(() => null)
  if (!response.ok) {
    const error = typeof data?.error === 'string' ? data.error : null
    return {
      ok: false,
      error: error ?? `request failed (${response.status})`,
      // A request that waits for the password confirmation is kept whatever
      // its status: it must not be dropped from the history
      final: isFinalFailure(response.status) && !isReauthRequired(data),
      reauthRequired: isReauthRequired(data),
    }
  }
  return { ok: true, data }
}

/**
 * Carry out one change of a membership through the data provider (the API, or
 * the browser's storage in demo mode) and report the outcome like `send`.
 */
async function change(
  run: (provider: DataProvider) => Promise<MembershipResult | undefined>,
  tabId: string,
): Promise<RequestResult> {
  try {
    const membership = await run(getDataProvider(tabId))
    return { ok: true, data: membership ? { ...membership } : null }
  } catch (error) {
    const status = statusOfError(error)
    return {
      ok: false,
      error:
        status === undefined
          ? 'could not reach the server'
          : (serverMessage(error) ?? `request failed (${status})`),
      final: status !== undefined && isFinalFailure(status),
      // A change of a membership never waits for the password
      reauthRequired: false,
    }
  }
}

/** How one request of an action ended: its part was applied, is kept for a retry, or is dropped. */
type Fate = 'applied' | 'retry' | 'removed'

const fateOf = (result: RequestResult): Fate =>
  result.ok ? 'applied' : result.final ? 'removed' : 'retry'

const plural = (count: number, noun: string) => `${count} ${noun}${count !== 1 ? 's' : ''}`

const hint = (direction: AdminUndoDirection) =>
  direction === 'undo' ? 'Ctrl+Y to redo' : 'Ctrl+Z to undo'

/**
 * The error toast; null when every request succeeded.
 *
 * When part of the action was dropped from the history, the toast says so,
 * with the server's reason: "This action could not be undone and was removed
 * from history: User not found". Otherwise it names the first failure and how
 * many of the action's requests failed.
 *
 * A request that only waits for the password to be confirmed is not an error
 * and is not counted: null when those are the only ones that did not pass.
 */
function failureMessage(
  direction: AdminUndoDirection,
  results: RequestResult[],
  noun: string,
): string | null {
  const failures = results.flatMap((result) => (result.ok || result.reauthRequired ? [] : [result]))
  if (failures.length === 0) return null

  const final = failures.filter((failure) => failure.final)
  if (final.length > 0) {
    const subject =
      results.length === 1 ? 'This action' : `${final.length} of ${results.length} ${noun}s`
    const done = direction === 'undo' ? 'undone' : 'redone'
    const was = results.length > 1 && final.length > 1 ? 'were' : 'was'
    return `${subject} could not be ${done} and ${was} removed from history: ${final[0].error}`
  }

  const scope = results.length === 1 ? '' : ` for ${failures.length} of ${results.length} ${noun}s`
  return `Failed to ${direction}${scope}: ${failures[0].error}`
}

// ============================================================================
// User actions (Admin > Users)
// ============================================================================

interface UserStep {
  /** The user fields the request sets */
  updates: { isSystemAdmin?: boolean; isActive?: boolean }
  /** Start of the success toast, e.g. "Re-enabled" in "Re-enabled 2 users" */
  verb: string
}

/** What undoing and redoing each kind of user action sends, and how it is reported. */
const USER_STEPS: Record<UserUndoAction['type'], Record<AdminUndoDirection, UserStep>> = {
  userDisable: {
    undo: { updates: { isActive: true }, verb: 'Re-enabled' },
    redo: { updates: { isActive: false }, verb: 'Re-disabled' },
  },
  userEnable: {
    undo: { updates: { isActive: false }, verb: 'Re-disabled' },
    redo: { updates: { isActive: true }, verb: 'Re-enabled' },
  },
  userMakeAdmin: {
    undo: { updates: { isSystemAdmin: false }, verb: 'Removed admin from' },
    redo: { updates: { isSystemAdmin: true }, verb: 'Re-granted admin to' },
  },
  userRemoveAdmin: {
    undo: { updates: { isSystemAdmin: true }, verb: 'Restored admin to' },
    redo: { updates: { isSystemAdmin: false }, verb: 'Re-removed admin from' },
  },
}

async function applyUserAction(
  action: UserUndoAction,
  direction: AdminUndoDirection,
  tabId: string,
): Promise<AdminUndoOutcome> {
  const { updates, verb } = USER_STEPS[action.type][direction]
  const results = await Promise.all(
    action.users.map((user) =>
      send(`/api/admin/users/${user.username}`, 'PATCH', tabId, {
        ...updates,
        // Undoing "Make admin" also restores the project memberships the
        // promotion created or changed; undoing "Remove admin" restores
        // the flag only
        ...(direction === 'undo' && getUndoMembershipOptions(action, user)),
      }),
    ),
  )

  const userIdsWith = (...fates: Fate[]) =>
    new Set(action.users.filter((_, i) => fates.includes(fateOf(results[i]))).map((u) => u.id))
  const split = splitUserAction(action, userIdsWith('retry', 'removed'))
  // Of the users that were not applied: `failed` are kept for a retry, the
  // others (`applied` of this second split) are dropped
  const rest = split.failed
    ? splitUserAction(split.failed, userIdsWith('retry'))
    : { applied: null, failed: null }

  // Redoing "Make admin" creates new memberships: record them on the
  // action so the next undo removes these, not the ones from the first run
  let applied = split.applied
  if (direction === 'redo' && applied?.type === 'userMakeAdmin') {
    applied = withRedoneMembershipChanges(
      applied,
      results.flatMap((result) =>
        result.ok ? [result.data?.membershipChanges as AdminMembershipChanges | undefined] : [],
      ),
    )
  }

  // No credentials go with these requests: the server accepts them while the
  // admin's password confirmation is fresh, and otherwise asks for it
  const reauthRequired = results.some((result) => !result.ok && result.reauthRequired)

  // Where the user has become the only Owner of a project since, the undo
  // leaves them that role: a project always keeps an Owner
  const ownedProjects = results.flatMap((result) =>
    result.ok ? ((result.data?.ownedProjectsKept as string[] | undefined) ?? []) : [],
  )
  const kept =
    ownedProjects.length > 0 ? `. Still the only Owner of ${ownedProjects.join(', ')}` : ''

  return {
    applied,
    failed: rest.failed,
    removed: rest.applied,
    message:
      failureMessage(direction, results, 'user') ??
      (reauthRequired
        ? null
        : `${verb} ${plural(action.users.length, 'user')}${kept} (${hint(direction)})`),
    reauthRequired,
    projectIds: [],
  }
}

// ============================================================================
// Member actions (project Members and Roles tabs, user page)
// ============================================================================

/** Keep the members at the positions where `keep` is true; null when none are. */
function pickMembers<A extends Exclude<MemberUndoAction, { type: 'memberRoleChange' }>>(
  action: A,
  members: A['members'],
  keep: (index: number) => boolean,
): A | null {
  const picked = members.filter((_, index) => keep(index))
  return picked.length > 0 ? { ...action, members: picked } : null
}

async function applyMemberAction(
  action: MemberUndoAction,
  direction: AdminUndoDirection,
  tabId: string,
): Promise<AdminUndoOutcome> {
  const projectId = getActionProjectId(action) as string
  const projectIds = [projectId]

  if (action.type === 'memberRoleChange') {
    const { member } = action
    const [roleId, roleName] =
      direction === 'undo'
        ? [member.previousRoleId, member.previousRoleName]
        : [member.newRoleId, member.newRoleName]
    const result = await change(
      (provider) => provider.updateMember(projectId, member.membershipId, { roleId }),
      tabId,
    )
    const fate = fateOf(result)
    return {
      applied: fate === 'applied' ? action : null,
      failed: fate === 'retry' ? action : null,
      removed: fate === 'removed' ? action : null,
      message:
        failureMessage(direction, [result], 'member') ??
        `${direction === 'undo' ? 'Role reverted to' : 'Role updated to'} ${roleName} (${hint(direction)})`,
      reauthRequired: false,
      projectIds,
    }
  }

  if (action.type === 'bulkMemberRoleChange') {
    const results = await Promise.all(
      action.members.map((member) =>
        change(
          (provider) =>
            provider.updateMember(projectId, member.membershipId, {
              roleId: direction === 'undo' ? member.previousRoleId : member.newRoleId,
            }),
          tabId,
        ),
      ),
    )
    const verb = direction === 'undo' ? 'Restored roles for' : 'Updated roles for'
    const fates = results.map(fateOf)
    return {
      applied: pickMembers(action, action.members, (i) => fates[i] === 'applied'),
      failed: pickMembers(action, action.members, (i) => fates[i] === 'retry'),
      removed: pickMembers(action, action.members, (i) => fates[i] === 'removed'),
      message:
        failureMessage(direction, results, 'member') ??
        `${verb} ${plural(action.members.length, 'member')} (${hint(direction)})`,
      reauthRequired: false,
      projectIds,
    }
  }

  // memberAdd and memberRemove: one direction adds the members, the other
  // removes them
  const adds = (action.type === 'memberRemove') === (direction === 'undo')
  const results = await Promise.all(
    action.members.map((member) =>
      adds
        ? change(
            (provider) =>
              provider.addMember(projectId, { userId: member.userId, roleId: member.roleId }),
            tabId,
          )
        : change(async (provider) => {
            await provider.removeMember(projectId, member.membershipId)
            return undefined
          }, tabId),
    ),
  )
  // A member that was added again has a new membership id: the next undo or
  // redo of this entry has to remove that membership, not the one that is gone
  const members = action.members.map((member, i) => {
    const result = results[i]
    const id = adds && result.ok ? result.data?.id : null
    return typeof id === 'string' ? { ...member, membershipId: id } : member
  })
  const verb = adds ? (direction === 'undo' ? 'Restored' : 'Added') : 'Removed'
  const fates = results.map(fateOf)
  return {
    applied: pickMembers(action, members, (i) => fates[i] === 'applied'),
    failed: pickMembers(action, members, (i) => fates[i] === 'retry'),
    removed: pickMembers(action, members, (i) => fates[i] === 'removed'),
    message:
      failureMessage(direction, results, 'member') ??
      `${verb} ${plural(action.members.length, 'member')} (${hint(direction)})`,
    reauthRequired: false,
    projectIds,
  }
}

/**
 * Send the requests that undo or redo `action`.
 *
 * @param tabId - Sent as `X-Tab-Id` so the originating tab skips its own SSE echo
 */
export function applyAdminAction(
  action: AdminUndoAction,
  direction: AdminUndoDirection,
  tabId: string,
): Promise<AdminUndoOutcome> {
  return isUserAction(action)
    ? applyUserAction(action, direction, tabId)
    : applyMemberAction(action, direction, tabId)
}
