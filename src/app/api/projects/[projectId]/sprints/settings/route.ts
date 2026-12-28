import { NextResponse } from 'next/server'
import { z } from 'zod'
import { handleApiError, validationError } from '@/lib/api-utils'
import {
  requireAuth,
  requireMembership,
  requirePermission,
  requireProjectByKey,
} from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { PERMISSIONS } from '@/lib/permissions'
import { getSystemSettings } from '@/lib/system-settings'
import type { SprintSystemDefaults } from '@/types'

// Time format validation regex (HH:mm)
const timeRegex = /^([01]\d|2[0-3]):([0-5]\d)$/

const updateSettingsSchema = z.object({
  defaultSprintDuration: z.number().int().min(1).max(90).optional(),
  autoCarryOverIncomplete: z.boolean().optional(),
  doneColumnIds: z.array(z.string()).optional(),
  defaultStartTime: z.string().regex(timeRegex, 'Invalid time format (HH:mm)').optional(),
  defaultEndTime: z.string().regex(timeRegex, 'Invalid time format (HH:mm)').optional(),
  storyPointScale: z.enum(['sequential', 'fibonacci']).nullable().optional(),
})

type RouteParams = { params: Promise<{ projectId: string }> }

/**
 * The system-wide sprint defaults, in the shape of the project settings.
 *
 * Sent with the project's settings so that members can resolve "use the global
 * default" (the story point scale on every board and backlog load) and "reset
 * to system defaults" without the admin-only GET /api/admin/settings. Only
 * these five values are shared; nothing else from the system settings is.
 */
async function getSprintSystemDefaults(): Promise<SprintSystemDefaults> {
  const system = await getSystemSettings()
  return {
    defaultSprintDuration: system.defaultSprintDuration,
    autoCarryOverIncomplete: system.defaultAutoCarryOver,
    defaultStartTime: system.defaultSprintStartTime,
    defaultEndTime: system.defaultSprintEndTime,
    storyPointScale: system.storyPointScale,
  }
}

/**
 * GET /api/projects/[projectId]/sprints/settings - Get sprint settings
 * Requires project membership
 * Returns default settings if none configured, and the system-wide defaults
 * (`systemDefaults`) next to the project's own values
 */
export async function GET(_request: Request, { params }: RouteParams) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    await requireMembership(user.id, projectId)

    let settings = await db.projectSprintSettings.findUnique({
      where: { projectId },
    })

    // Return hardcoded defaults for legacy projects without settings.
    // New projects get system defaults baked in at creation time.
    if (!settings) {
      settings = {
        id: '',
        projectId,
        defaultSprintDuration: 14,
        autoCarryOverIncomplete: true,
        doneColumnIds: '[]',
        defaultStartTime: '09:00',
        defaultEndTime: '17:00',
        storyPointScale: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }
    }

    // Parse doneColumnIds from JSON string
    return NextResponse.json({
      defaultSprintDuration: settings.defaultSprintDuration,
      autoCarryOverIncomplete: settings.autoCarryOverIncomplete,
      doneColumnIds: settings.doneColumnIds,
      defaultStartTime: settings.defaultStartTime,
      defaultEndTime: settings.defaultEndTime,
      storyPointScale: settings.storyPointScale,
      systemDefaults: await getSprintSystemDefaults(),
    })
  } catch (error) {
    return handleApiError(error, 'fetch sprint settings')
  }
}

/**
 * PATCH /api/projects/[projectId]/sprints/settings - Update sprint settings
 * Requires project admin role
 */
export async function PATCH(request: Request, { params }: RouteParams) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    await requirePermission(user.id, projectId, PERMISSIONS.SPRINTS_MANAGE)

    const body = await request.json()
    const result = updateSettingsSchema.safeParse(body)

    if (!result.success) {
      return validationError(result)
    }

    const {
      defaultSprintDuration,
      autoCarryOverIncomplete,
      doneColumnIds,
      defaultStartTime,
      defaultEndTime,
      storyPointScale,
    } = result.data

    const settings = await db.projectSprintSettings.upsert({
      where: { projectId },
      create: {
        projectId,
        ...(defaultSprintDuration !== undefined && { defaultSprintDuration }),
        ...(autoCarryOverIncomplete !== undefined && { autoCarryOverIncomplete }),
        ...(doneColumnIds !== undefined && { doneColumnIds: doneColumnIds }),
        ...(defaultStartTime !== undefined && { defaultStartTime }),
        ...(defaultEndTime !== undefined && { defaultEndTime }),
        ...(storyPointScale !== undefined && { storyPointScale }),
      },
      update: {
        ...(defaultSprintDuration !== undefined && { defaultSprintDuration }),
        ...(autoCarryOverIncomplete !== undefined && { autoCarryOverIncomplete }),
        ...(doneColumnIds !== undefined && { doneColumnIds: doneColumnIds }),
        ...(defaultStartTime !== undefined && { defaultStartTime }),
        ...(defaultEndTime !== undefined && { defaultEndTime }),
        ...(storyPointScale !== undefined && { storyPointScale }),
      },
    })

    return NextResponse.json({
      defaultSprintDuration: settings.defaultSprintDuration,
      autoCarryOverIncomplete: settings.autoCarryOverIncomplete,
      doneColumnIds: settings.doneColumnIds,
      defaultStartTime: settings.defaultStartTime,
      defaultEndTime: settings.defaultEndTime,
      storyPointScale: settings.storyPointScale,
      systemDefaults: await getSprintSystemDefaults(),
    })
  } catch (error) {
    return handleApiError(error, 'update sprint settings')
  }
}
