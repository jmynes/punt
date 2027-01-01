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

/** The role that owns a project (see requireProjectOwner in auth-helpers.ts). */
export const OWNER_ROLE = 'Owner'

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
