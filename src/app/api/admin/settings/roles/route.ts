import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { Prisma } from '@/generated/prisma/client'
import { handleApiError } from '@/lib/api-utils'
import { requireSystemAdmin } from '@/lib/auth-helpers'
import { projectEvents } from '@/lib/events'
import { ALL_PERMISSIONS, isValidPermission } from '@/lib/permissions/constants'
import { loadDefaultRoleSettings } from '@/lib/permissions/create-default-roles'
import {
  DEFAULT_ROLES,
  getDefaultRoleSettings,
  isOwnerRoleName,
  normalizeRoleSettings,
  OWNER_NAME_RESERVED,
} from '@/lib/permissions/default-role-settings'
import { DEFAULT_ROLE_NAMES } from '@/lib/permissions/presets'
import { OWNER_ROLE } from '@/lib/project-owners'
import { updateSystemSettingsRow } from '@/lib/system-settings'

// Schema for updating role settings
const roleConfigSchema = z.object({
  name: z.string().trim().min(1).max(50).optional(),
  permissions: z.array(z.string()).optional(),
  color: z.string().optional(),
  description: z.string().optional(),
  position: z.number().optional(),
})

const customRoleSchema = z.object({
  id: z.string(),
  name: z.string().trim().min(1).max(50),
  permissions: z.array(z.string()),
  color: z.string(),
  description: z.string(),
  position: z.number(),
})

const updateRoleSettingsSchema = z.object({
  Owner: roleConfigSchema.optional(),
  Admin: roleConfigSchema.optional(),
  Member: roleConfigSchema.optional(),
  customRoles: z.array(customRoleSchema).optional(),
})

/**
 * GET /api/admin/settings/roles - Get default role settings
 */
export async function GET() {
  try {
    await requireSystemAdmin()

    const { defaults: roleSettings, customRoles } = await loadDefaultRoleSettings()

    return NextResponse.json({
      roleSettings,
      customRoles,
      availablePermissions: ALL_PERMISSIONS,
      roleNames: Object.values(DEFAULT_ROLE_NAMES),
    })
  } catch (error) {
    return handleApiError(error, 'get role settings')
  }
}

/**
 * PATCH /api/admin/settings/roles - Update default role settings
 */
export async function PATCH(request: Request) {
  try {
    const currentUser = await requireSystemAdmin()
    const tabId = request.headers.get('X-Tab-Id') || undefined

    const body = await request.json()
    const parsed = updateRoleSettingsSchema.safeParse(body)

    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid request data' }, { status: 400 })
    }

    const updates = parsed.data

    // The role that owns a project is found by its name (see
    // `default-role-settings.ts`): it keeps it, and no other role has it
    if (updates.Owner?.name !== undefined && updates.Owner.name !== OWNER_ROLE) {
      return NextResponse.json({ error: 'The Owner role cannot be renamed' }, { status: 400 })
    }

    const { defaults, customRoles } = await loadDefaultRoleSettings()

    // Merge updates for default roles
    for (const role of DEFAULT_ROLES) {
      const { permissions, ...fields } = updates[role] ?? {}
      Object.assign(defaults[role], fields)
      if (permissions) defaults[role].permissions = permissions.filter(isValidPermission)
    }
    // The custom roles are sent as a whole list, or left out and kept
    const updatedCustomRoles =
      updates.customRoles?.map((role) => ({
        ...role,
        permissions: role.permissions.filter(isValidPermission),
      })) ?? customRoles

    const names = [defaults.Admin, defaults.Member, ...updatedCustomRoles].map((role) => role.name)
    if (names.some(isOwnerRoleName)) {
      return NextResponse.json({ error: OWNER_NAME_RESERVED }, { status: 400 })
    }
    if (new Set(names).size !== names.length) {
      return NextResponse.json({ error: 'Each role needs a name of its own' }, { status: 400 })
    }

    const settings = normalizeRoleSettings({ defaults, customRoles: updatedCustomRoles })

    // Save to database
    await updateSystemSettingsRow({
      defaultRolePermissions: {
        ...settings.defaults,
        _customRoles: settings.customRoles,
      } as unknown as Prisma.InputJsonValue,
    })

    // Emit SSE event for real-time updates
    projectEvents.emitSettingsEvent({
      type: 'settings.roles.updated',
      userId: currentUser.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json({
      roleSettings: settings.defaults,
      customRoles: settings.customRoles,
      message: 'Default role settings updated successfully',
    })
  } catch (error) {
    return handleApiError(error, 'update role settings')
  }
}

/**
 * POST /api/admin/settings/roles - Reset to default presets
 */
export async function POST(request: Request) {
  try {
    const currentUser = await requireSystemAdmin()
    const tabId = request.headers.get('X-Tab-Id') || undefined

    const defaults = getDefaultRoleSettings()

    // Reset to default presets
    await updateSystemSettingsRow({
      defaultRolePermissions: defaults as unknown as Prisma.InputJsonValue,
    })

    // Emit SSE event for real-time updates
    projectEvents.emitSettingsEvent({
      type: 'settings.roles.updated',
      userId: currentUser.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json({
      roleSettings: defaults,
      message: 'Role settings reset to defaults',
    })
  } catch (error) {
    return handleApiError(error, 'reset role settings')
  }
}
