import { db } from '@/lib/db'

/**
 * Who may receive an event on the global event streams (`/api/users/events`
 * and `/api/projects/events`).
 *
 * Those streams are open to every signed-in user, so each event is delivered
 * only to the users who may know about it. `projectEvents` (events.ts) asks
 * these functions once per event, with the ids of the users who have a stream
 * open (`candidates`), and filters its subscribers in memory with the answer.
 *
 * Nothing is cached: every event reads the database, so a membership or admin
 * change takes effect with the next event. Disabled accounts are never part of
 * an audience.
 */

/**
 * The candidates who can see a project: its members and the system admins.
 * This is the rule of `visibleProjectsWhere()` and `requireMembership()`.
 * A project that no longer exists has no members, so only system admins match.
 */
export async function resolveProjectAudience(
  projectId: string,
  candidates: readonly string[],
): Promise<string[]> {
  if (candidates.length === 0) return []
  const users = await db.user.findMany({
    where: {
      id: { in: [...candidates] },
      isActive: true,
      OR: [{ isSystemAdmin: true }, { projects: { some: { projectId } } }],
    },
    select: { id: true },
  })
  return users.map((user) => user.id)
}

/**
 * The candidates who can see another user's account: system admins (they
 * manage every account) and `teammates`, the users who share at least one
 * project with that user (they see the user's name and avatar there). A system
 * admin is listed under `admins` only.
 */
export async function resolveUserAudience(
  userId: string,
  candidates: readonly string[],
): Promise<{ admins: string[]; teammates: string[] }> {
  if (candidates.length === 0) return { admins: [], teammates: [] }
  const users = await db.user.findMany({
    where: {
      id: { in: [...candidates] },
      isActive: true,
      OR: [
        { isSystemAdmin: true },
        { projects: { some: { project: { members: { some: { userId } } } } } },
      ],
    },
    select: { id: true, isSystemAdmin: true },
  })
  return {
    admins: users.filter((user) => user.isSystemAdmin).map((user) => user.id),
    teammates: users.filter((user) => !user.isSystemAdmin).map((user) => user.id),
  }
}

/** The candidates who are system admins. */
export async function resolveSystemAdmins(candidates: readonly string[]): Promise<string[]> {
  if (candidates.length === 0) return []
  const users = await db.user.findMany({
    where: { id: { in: [...candidates] }, isActive: true, isSystemAdmin: true },
    select: { id: true },
  })
  return users.map((user) => user.id)
}
