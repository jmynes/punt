/**
 * A project always keeps an Owner.
 *
 * Three things can take the last one away: an Owner is given another role, an
 * Owner's membership ends, and an Owner's account is deleted. Each is allowed
 * while another Owner is there, so each has to check that, and two of them
 * running at the same moment must not both find the other still in place.
 *
 * They take the same lock before they look: the membership rows of the
 * project, always in the same order. The second one waits until the first has
 * committed and then counts what is left.
 *
 * IMPORTANT: server-side only.
 */

import { Prisma } from '@/generated/prisma/client'
import { DEFAULT_ROLE_NAMES } from '@/lib/permissions/presets'
import { lockProject } from '@/lib/ticket-number'

/** The role that owns a project (see requireProjectOwner in auth-helpers.ts). */
export const OWNER_ROLE = DEFAULT_ROLE_NAMES.OWNER

/**
 * Lock the memberships of these projects for the rest of the transaction.
 * Nobody can stop being an Owner of them (another role, removed, account
 * deleted) until it ends, and a change that was under way is waited for.
 *
 * Read who the Owners are only after this.
 */
export async function lockProjectMemberships(
  tx: Prisma.TransactionClient,
  projectIds: readonly string[],
): Promise<void> {
  if (projectIds.length === 0) return
  await tx.$queryRaw`
    SELECT "id" FROM "ProjectMember"
    WHERE "projectId" IN (${Prisma.join([...projectIds])})
    ORDER BY "id"
    FOR UPDATE`
}

/**
 * Inside a transaction, before a member stops being an Owner (a change of
 * role, or the end of the membership): the project must keep another Owner.
 *
 * Takes the project's lock and the lock on its memberships first, so that two
 * such changes run one after the other and the second sees what the first
 * did: two Owners who demote or remove each other at the same moment cannot
 * leave the project without one, and neither can an Owner who steps down
 * while the other deletes their account (which takes the second lock).
 *
 * A transaction that changes memberships in several projects takes all the
 * project locks first (`lockProjects`), then those of the memberships.
 *
 * @returns false when the member is the project's only Owner
 */
export async function keepsAnOwner(
  tx: Prisma.TransactionClient,
  projectId: string,
  memberId: string,
): Promise<boolean> {
  await lockProject(tx, projectId)
  await lockProjectMemberships(tx, [projectId])
  const member = await tx.projectMember.findFirst({
    where: { id: memberId, projectId },
    select: { role: { select: { name: true } } },
  })
  if (member?.role.name !== OWNER_ROLE) return true
  const others = await tx.projectMember.count({
    where: { projectId, role: { name: OWNER_ROLE }, id: { not: memberId } },
  })
  return others > 0
}
