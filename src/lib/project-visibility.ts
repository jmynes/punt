import type { Prisma } from '@/generated/prisma/client'

/** The fields of a user that decide which projects they can see. */
export type ProjectViewer = { id: string; isSystemAdmin: boolean }

/**
 * Prisma filter for the projects a user can see.
 *
 * This is the rule of the project list (GET /api/projects) and of
 * requireMembership(): a user sees the projects they are a member of, and a
 * system admin sees every project. Use it for anything that reads across
 * projects (dashboard totals, chat context), so those never show more than
 * the project list does.
 */
export function visibleProjectsWhere(viewer: ProjectViewer): Prisma.ProjectWhereInput {
  if (viewer.isSystemAdmin) return {}
  return { members: { some: { userId: viewer.id } } }
}
