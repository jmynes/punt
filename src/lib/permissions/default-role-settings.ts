/**
 * The default roles of new projects, as an administrator set them
 * (`SystemSettings.defaultRolePermissions`, Admin > Default roles).
 *
 * Read in three places, always through `parseDefaultRoleSettings()`: the admin
 * settings route, the creation of a project and "Reset to defaults" in a
 * project. What it returns can always be written as the roles of a project:
 *
 * - The Owner role is called "Owner", has every permission and ranks first.
 *   A project's Owners are the members of the role with that name
 *   (`OWNER_ROLE` in `@/lib/project-owners`), so its name cannot be changed.
 *   The settings route refuses to; a name stored by an earlier version, or
 *   brought along by a backup, is not used.
 * - Every name is there once (the names of a project's roles are unique), and
 *   the positions are 0..n-1.
 *
 * Pure: also used by the role editors in the client.
 */

import { ALL_PERMISSIONS, isValidPermission, PERMISSIONS, type Permission } from './constants'
import {
  DEFAULT_ROLE_NAMES,
  type DefaultRoleName,
  ROLE_COLORS,
  ROLE_DESCRIPTIONS,
  ROLE_POSITIONS,
  ROLE_PRESETS,
} from './presets'

/** A default role as it is stored and as a project gets it. */
export interface RoleConfig {
  name: string
  permissions: Permission[]
  color: string
  description: string
  position: number
}

/** A role an administrator added to the built-in ones. */
export interface CustomRoleConfig extends RoleConfig {
  id: string
}

export type DefaultRoleSettings = Record<DefaultRoleName, RoleConfig>

export interface ParsedRoleSettings {
  defaults: DefaultRoleSettings
  customRoles: CustomRoleConfig[]
}

/** The built-in roles, highest first. */
export const DEFAULT_ROLES: readonly DefaultRoleName[] = Object.values(DEFAULT_ROLE_NAMES)

/**
 * Whether a role name reads as the Owner role's. Only the Owner role itself
 * may have such a name: an "owner" next to "Owner" would look like the role
 * that owns the project and not be it.
 */
export function isOwnerRoleName(name: string): boolean {
  return name.trim().toLowerCase() === DEFAULT_ROLE_NAMES.OWNER.toLowerCase()
}

/** Why a role other than the Owner role is not given its name. */
export const OWNER_NAME_RESERVED = 'Only the Owner role of a project can have this name'

/** The roles a project gets when no administrator changed the defaults. */
export function getDefaultRoleSettings(): DefaultRoleSettings {
  const preset = (name: DefaultRoleName): RoleConfig => ({
    name,
    permissions: [...ROLE_PRESETS[name]],
    color: ROLE_COLORS[name],
    description: ROLE_DESCRIPTIONS[name],
    position: ROLE_POSITIONS[name],
  })
  return { Owner: preset('Owner'), Admin: preset('Admin'), Member: preset('Member') }
}

/** `name`, or the first of "name (2)", "name (3)", ... that is not in `taken`. */
export function freeRoleName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name
  let suffix = 2
  while (taken.has(`${name} (${suffix})`)) suffix++
  return `${name} (${suffix})`
}

/**
 * Make settings writable as the roles of one project: see the top of the file.
 * A role whose name is taken or reserved keeps everything else and gets the
 * next free name.
 */
export function normalizeRoleSettings({
  defaults,
  customRoles,
}: ParsedRoleSettings): ParsedRoleSettings {
  const taken = new Set<string>([DEFAULT_ROLE_NAMES.OWNER])
  const named = <T extends RoleConfig>(role: T, fallback: string): T => {
    const wanted = role.name.trim()
    const name = freeRoleName(wanted && !isOwnerRoleName(wanted) ? wanted : fallback, taken)
    taken.add(name)
    return { ...role, name }
  }

  const owner = {
    ...defaults.Owner,
    name: DEFAULT_ROLE_NAMES.OWNER,
    permissions: [...ALL_PERMISSIONS],
  }
  const admin = named(defaults.Admin, DEFAULT_ROLE_NAMES.ADMIN)
  const member = named(defaults.Member, DEFAULT_ROLE_NAMES.MEMBER)
  const custom = customRoles.map((role) => named(role, 'Custom role'))

  // (sort is stable: of roles on one position the built-in ones come first)
  const ranked = [admin, member, ...custom].sort((a, b) => a.position - b.position)
  owner.position = ROLE_POSITIONS.Owner
  for (const [index, role] of ranked.entries()) role.position = index + 1

  return { defaults: { Owner: owner, Admin: admin, Member: member }, customRoles: custom }
}

/**
 * Read the stored settings. Handles native JSON and the string older versions
 * stored, and for a built-in role both a list of permissions (older still) and
 * the full configuration. Anything unreadable falls back to the presets.
 */
export function parseDefaultRoleSettings(value: unknown): ParsedRoleSettings {
  const defaults = getDefaultRoleSettings()
  let customRoles: CustomRoleConfig[] = []

  let stored: Record<string, unknown> = {}
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value
    if (typeof parsed === 'object' && parsed !== null) stored = parsed as Record<string, unknown>
  } catch {
    // Not JSON: the presets
  }

  for (const role of DEFAULT_ROLES) {
    const config = stored[role]
    if (Array.isArray(config)) {
      defaults[role].permissions = config.filter(isValidPermission)
    } else if (typeof config === 'object' && config !== null) {
      Object.assign(defaults[role], readRoleConfig(config as Record<string, unknown>))
    }
  }

  if (Array.isArray(stored._customRoles)) {
    customRoles = stored._customRoles
      .filter(
        (role): role is Record<string, unknown> =>
          typeof role === 'object' && role !== null && typeof role.name === 'string',
      )
      .map((role, index) => ({
        name: '',
        permissions: [],
        color: ROLE_COLORS.Member,
        description: '',
        position: 100,
        ...readRoleConfig(role),
        id: typeof role.id === 'string' && role.id ? role.id : `custom-${index}`,
      }))
  }

  return normalizeRoleSettings({ defaults, customRoles })
}

/** The fields of a stored role that are there and of the right type. */
function readRoleConfig(config: Record<string, unknown>): Partial<RoleConfig> {
  return {
    ...(typeof config.name === 'string' && config.name.trim() && { name: config.name.trim() }),
    ...(Array.isArray(config.permissions) && {
      permissions: config.permissions.filter(isValidPermission),
    }),
    ...(typeof config.color === 'string' && { color: config.color }),
    ...(typeof config.description === 'string' && { description: config.description }),
    ...(typeof config.position === 'number' && { position: config.position }),
  }
}

/** A role of a project, as far as finding its default goes. */
export interface ProjectRole {
  id: string
  name: string
  isDefault: boolean
  position: number
  permissions: readonly string[]
}

/** What only the Owner role has by default: it tells a renamed one from a renamed Admin. */
const OWNER_ONLY: readonly Permission[] = [PERMISSIONS.PROJECT_DELETE, PERMISSIONS.MEMBERS_ADMIN]

/**
 * The built-in role that is this project's Owner role under another name:
 * one made by a version in which it could be renamed. Null when the project
 * has an "Owner", or when no role can be told to be it.
 *
 * It is a built-in role that is not called "Admin" or "Member" and that may
 * delete the project and administer its roles; the highest of them.
 */
export function findRenamedOwnerRole<T extends ProjectRole>(roles: readonly T[]): T | null {
  if (roles.some((role) => role.name === DEFAULT_ROLE_NAMES.OWNER)) return null
  const candidates = roles
    .filter(
      (role) =>
        role.isDefault &&
        !(DEFAULT_ROLES as readonly string[]).includes(role.name) &&
        OWNER_ONLY.every((permission) => role.permissions.includes(permission)),
    )
    .sort((a, b) => a.position - b.position)
  return candidates[0] ?? null
}

/**
 * Which role of a project is which built-in role, whatever order they are in.
 *
 * A role is recognised by its name, never by its position: after a reorder
 * the role on Admin's old place can be "Member", and taking it for Admin would
 * give every Member the permissions of an Admin. Built-in roles that were
 * renamed in the project are matched to what is left, by rank.
 *
 * "Owner" is the role with that name, built-in or not, because that is the
 * role whose members own the project.
 *
 * @param defaults - The configured defaults: a role may have got its name there
 */
export function matchDefaultRoles<T extends ProjectRole>(
  roles: readonly T[],
  defaults: DefaultRoleSettings = getDefaultRoleSettings(),
): Map<DefaultRoleName, T> {
  const matched = new Map<DefaultRoleName, T>()
  const used = new Set<string>()
  const match = (preset: DefaultRoleName, role: T | null | undefined) => {
    if (!role || matched.has(preset) || used.has(role.id)) return
    matched.set(preset, role)
    used.add(role.id)
  }

  match(
    'Owner',
    roles.find((role) => role.name === DEFAULT_ROLE_NAMES.OWNER) ?? findRenamedOwnerRole(roles),
  )
  const builtIn = (name: string) =>
    roles.find((role) => role.isDefault && role.name === name && !used.has(role.id))
  for (const preset of DEFAULT_ROLES) match(preset, builtIn(defaults[preset].name))
  for (const preset of DEFAULT_ROLES) match(preset, builtIn(preset))

  // What is left was renamed in the project. One of them for every place: the
  // highest is the Owner role. Too few to tell: nobody is made an Owner by a
  // guess, they fill the places from the bottom.
  const open = DEFAULT_ROLES.filter((preset) => !matched.has(preset))
  const left = roles
    .filter((role) => role.isDefault && !used.has(role.id))
    .sort((a, b) => a.position - b.position)
  if (open[0] === 'Owner' && left.length >= open.length) match('Owner', left.shift())
  const places = open.filter((preset) => !matched.has(preset))
  while (places.length > 0 && left.length > 0) {
    const place = places.pop()
    if (place) match(place, left.pop())
  }
  return matched
}
