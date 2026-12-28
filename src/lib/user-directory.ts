/**
 * What one user may learn about the other accounts of the installation.
 *
 * The rules, in one place:
 *
 * - Email addresses of other people are sent to system admins only. Everyone
 *   else gets names, usernames and avatars (`USER_SELECT_SUMMARY`, and
 *   `memberUserSelect()` below for the member endpoints).
 * - A system admin can browse and search every account.
 * - Someone who manages a project's members without being a system admin:
 *   - where anyone can register (`isRegistrationOpen()`), cannot browse at
 *     all. They add a person by that person's exact username or exact email
 *     address (`findUserToAdd()`); a miss gets one fixed answer
 *     (`NO_SUCH_USER`) and misses are rate limited;
 *   - where registration is closed, can browse names and usernames, never
 *     search by email address.
 */

import { equalsIgnoreCase } from '@/lib/case-insensitive'
import { db } from '@/lib/db'
import { isRegistrationOpen } from '@/lib/registration'

export interface DirectoryViewer {
  isSystemAdmin: boolean
}

/**
 * How the viewer may look for users to add to a project they manage:
 * `browse` a list, or name one person `exact`ly.
 */
export type DirectoryMode = 'browse' | 'exact'

export async function directoryModeFor(viewer: DirectoryViewer): Promise<DirectoryMode> {
  if (viewer.isSystemAdmin) return 'browse'
  return (await isRegistrationOpen()) ? 'exact' : 'browse'
}

/** Whether the viewer is sent other people's email addresses. */
export function seesEmailAddresses(viewer: DirectoryViewer): boolean {
  return viewer.isSystemAdmin
}

/**
 * The fields of a project member's account that the viewer is sent. Prisma
 * leaves a field out when its select is `false`: for anyone but a system
 * admin the address is not read from the database at all.
 */
export function memberUserSelect(viewer: DirectoryViewer) {
  return {
    id: true,
    username: true,
    name: true,
    email: seesEmailAddresses(viewer),
    avatar: true,
  }
}

/**
 * The one answer to "add this person" when it cannot be done for a reason
 * that would tell the caller something about an account they were not shown:
 * no such account, a disabled account, or an email address of an account that
 * is already a member.
 */
export const NO_SUCH_USER =
  'No user found. Enter the exact username or email address of an active account.'

export interface UserToAdd {
  id: string
  isActive: boolean
  /** The account was named by its username (or id), not by its email address. */
  namedByUsername: boolean
  /** The account is already a member of the project. */
  isMember: boolean
}

/**
 * The account an add-member request names, by id or by exact username or
 * exact email address (ignoring case, never a part of either), together with
 * whether it is already in the project. One query either way, so a miss and
 * a hit cost the same.
 */
export async function findUserToAdd(
  named: { userId: string } | { identifier: string },
  projectId: string,
): Promise<UserToAdd | null> {
  const identifier = 'identifier' in named ? named.identifier.normalize('NFC') : null

  const user = await db.user.findFirst({
    where:
      identifier === null
        ? { id: (named as { userId: string }).userId }
        : {
            OR: [
              { username: equalsIgnoreCase(identifier) },
              { email: equalsIgnoreCase(identifier) },
            ],
          },
    select: {
      id: true,
      username: true,
      isActive: true,
      projects: { where: { projectId }, select: { id: true } },
    },
  })
  if (!user) return null

  return {
    id: user.id,
    isActive: user.isActive,
    namedByUsername:
      identifier === null || user.username.toLowerCase() === identifier.toLowerCase(),
    isMember: user.projects.length > 0,
  }
}
