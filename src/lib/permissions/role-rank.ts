/**
 * Role rank: who may hand out which role.
 *
 * A project's roles are ordered by `position`, 0 being the highest. The rule,
 * for adding a member with a role and for changing a member's role alike:
 *
 *   a role can be assigned only by someone whose own role ranks strictly
 *   above it (a lower position number). A system admin may assign any role.
 *
 * Nobody hands out their own rank or a higher one, so `members.manage` cannot
 * be used to give an account more access than its holder has. That includes
 * the top role: only a system admin can make a second Owner.
 *
 * Pure functions, shared by the server check (`canAssignRole` in `check.ts`)
 * and the role pickers in the client, so the pickers offer what the server
 * accepts.
 */

/** The person assigning a role, as far as rank is concerned. */
export interface RoleAssigner {
  isSystemAdmin: boolean
  /** Position of their role in the project; null when they are not a member */
  rolePosition: number | null
}

/** Whether `assigner` may give someone the role at `rolePosition`. */
export function canAssignRolePosition(assigner: RoleAssigner, rolePosition: number): boolean {
  if (assigner.isSystemAdmin) return true
  if (assigner.rolePosition === null) return false
  return assigner.rolePosition < rolePosition
}

/**
 * The roles of a list that `assigner` may give to another member. They are
 * also the roles a member may move themselves to: stepping down only.
 */
export function assignableRoles<T extends { position: number }>(
  roles: readonly T[],
  assigner: RoleAssigner,
): T[] {
  return roles.filter((role) => canAssignRolePosition(assigner, role.position))
}
