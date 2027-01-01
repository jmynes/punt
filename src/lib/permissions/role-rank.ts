/**
 * Role rank: who may hand out which role, and who may manage whom.
 *
 * A project's roles are ordered by `position`, 0 being the highest. The rule,
 * for adding a member with a role and for changing a member's role alike:
 *
 *   a role can be assigned only by someone whose own role ranks strictly
 *   above it (a lower position number). A system admin may assign any role.
 *
 * Nobody below the top hands out their own rank or a higher one, so
 * `members.manage` cannot be used to give an account more access than its
 * holder has.
 *
 * The top role is the exception: its holders are peers. An Owner may make
 * another member an Owner, and may demote or remove another Owner. (That a
 * project always keeps one Owner is checked where the change is written.)
 *
 * The same comparison decides whose membership someone may change or end: a
 * member of a role they could hand out.
 *
 * `members.admin` (roles and per-member permission overrides) is bounded by the
 * same rank, and by what its holder may do themselves:
 *
 *   a role can be edited, deleted or moved only by someone whose own role
 *   ranks strictly above it (an Owner also the Owner role), and it is moved
 *   only among the places below them;
 *
 *   a permission can be given, to a role or to a member as an override, only
 *   by someone who holds it themselves.
 *
 * So `members.admin` cannot be used to gain a permission, for oneself or for
 * anybody else. A system admin is not bound by either.
 *
 * Pure functions, shared by the server checks (`canAssignRole`,
 * `canManageMember` and `getRoleManager` in `check.ts`) and the role pickers
 * and the role editor in the client, so they offer what the server accepts.
 */

/** Position of the highest role of a project (Owner). */
export const TOP_ROLE_POSITION = 0

/** The person assigning a role, as far as rank is concerned. */
export interface RoleAssigner {
  isSystemAdmin: boolean
  /** Position of their role in the project; null when they are not a member */
  rolePosition: number | null
}

/**
 * Whether `assigner` may give someone the role at `rolePosition`; also whether
 * they may change or end the membership of someone who holds that role.
 */
export function canAssignRolePosition(assigner: RoleAssigner, rolePosition: number): boolean {
  if (assigner.isSystemAdmin) return true
  if (assigner.rolePosition === null) return false
  // Holders of the top role are peers: they may hand it out
  if (assigner.rolePosition === TOP_ROLE_POSITION && rolePosition === TOP_ROLE_POSITION) return true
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

/** The person changing roles or overrides: their rank and what they may do. */
export interface RoleManager extends RoleAssigner {
  /** The permissions they effectively hold in the project (role and overrides) */
  permissions: readonly string[]
}

/**
 * Whether `manager` may edit or delete the role at `rolePosition`, or change
 * the permission overrides of a member who holds it: a role strictly below
 * their own, and for an Owner the Owner role too.
 */
export function canManageRolePosition(manager: RoleAssigner, rolePosition: number): boolean {
  return canAssignRolePosition(manager, rolePosition)
}

/** Whether `manager` may give `permission` to a role or to a member. */
export function canGrantPermission(manager: RoleManager, permission: string): boolean {
  return manager.isSystemAdmin || manager.permissions.includes(permission)
}

/**
 * The permissions a change would give that `manager` may not give: those in
 * `after` that are not in `before` and that the manager does not hold. Empty
 * when the change is allowed. Taking a permission away is never in the list,
 * and neither is one the role or member already had.
 */
export function ungrantablePermissions(
  manager: RoleManager,
  before: readonly string[],
  after: readonly string[],
): string[] {
  const had = new Set(before)
  return [...new Set(after)].filter(
    (permission) => !had.has(permission) && !canGrantPermission(manager, permission),
  )
}

/**
 * Whether `manager` may put the roles in the order `orderedIds` (the ids of
 * all roles, highest first). Every role that changes place must be one they
 * may manage, and its new place one they could manage a role at: nothing moves
 * to, from or past their own rank.
 *
 * @param roles - The roles as they are now
 */
export function canReorderRoles(
  manager: RoleAssigner,
  roles: ReadonlyArray<{ id: string; position: number }>,
  orderedIds: readonly string[],
): boolean {
  if (manager.isSystemAdmin) return true
  const current = new Map(roles.map((role) => [role.id, role.position]))
  return orderedIds.every((id, index) => {
    const position = current.get(id)
    if (position === undefined) return false
    if (position === index) return true
    return canManageRolePosition(manager, position) && canManageRolePosition(manager, index)
  })
}
