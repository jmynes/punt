import { NextResponse } from 'next/server'
import { z } from 'zod'
import { Prisma } from '@/generated/prisma/client'
import { handleApiError, validationError } from '@/lib/api-utils'
import { requireSystemAdmin } from '@/lib/auth-helpers'
import { getEmailSettings } from '@/lib/email/settings'
import { projectEvents } from '@/lib/events'
import { getSystemSettings, updateSystemSettingsRow } from '@/lib/system-settings'

// URL validation regex - allows http(s) URLs
const urlRegex = /^https?:\/\/[^\s/$.?#].[^\s]*$/i

const UpdateSettingsSchema = z.object({
  // Branding settings
  appName: z.string().min(1).max(50).optional(),
  logoMode: z.enum(['default', 'letter', 'custom']).optional(),
  logoLetter: z.string().min(1).max(2).optional(),
  logoGradientFrom: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/, 'Invalid hex color')
    .optional(),
  logoGradientTo: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/, 'Invalid hex color')
    .optional(),

  // Upload settings
  maxImageSizeMB: z.number().int().min(1).max(100).optional(),
  maxVideoSizeMB: z.number().int().min(1).max(500).optional(),
  maxDocumentSizeMB: z.number().int().min(1).max(100).optional(),
  maxAttachmentsPerTicket: z.number().int().min(1).max(50).optional(),
  allowedImageTypes: z.array(z.string()).optional(),
  allowedVideoTypes: z.array(z.string()).optional(),
  allowedDocumentTypes: z.array(z.string()).optional(),

  // Board settings
  showAddColumnButton: z.boolean().optional(),
  storyPointScale: z.enum(['sequential', 'fibonacci']).optional(),

  // Chat settings
  claudeCliChatEnabled: z.boolean().optional(),

  // Email settings
  emailEnabled: z.boolean().optional(),
  emailProvider: z.enum(['none', 'smtp', 'resend', 'console']).optional(),
  emailFromAddress: z.string().email().optional().or(z.literal('')),
  emailFromName: z.string().max(100).optional(),
  smtpHost: z.string().max(255).optional(),
  smtpPort: z.number().int().min(1).max(65535).optional(),
  smtpUsername: z.string().max(255).optional(),
  smtpSecure: z.boolean().optional(),
  emailPasswordReset: z.boolean().optional(),
  emailWelcome: z.boolean().optional(),
  emailVerification: z.boolean().optional(),
  emailInvitations: z.boolean().optional(),

  // Repository configuration
  canonicalRepoUrl: z.string().regex(urlRegex, 'Invalid URL format').max(500).optional().nullable(),
  repoHostingProvider: z
    .enum(['github', 'gitlab', 'bitbucket', 'gitea', 'codeberg', 'other'])
    .optional()
    .nullable(),
  forkRepoUrl: z.string().regex(urlRegex, 'Invalid URL format').max(500).optional().nullable(),

  // Agent configuration defaults
  defaultBranchTemplate: z.string().max(200).optional(),
  defaultAgentGuidance: z.string().max(10000).optional().nullable(),

  // Default project settings
  defaultCommitPatterns: z
    .array(
      z.object({
        id: z.string(),
        pattern: z.string(),
        action: z.enum(['close', 'in_progress', 'reference']),
        isRegex: z.boolean().optional(),
        enabled: z.boolean().optional(),
        keywords: z.array(z.string()).optional(),
      }),
    )
    .optional()
    .nullable(),
  defaultEnvironmentBranches: z
    .array(
      z.object({
        id: z.string(),
        environment: z.string(),
        branchName: z.string(),
        color: z.string().optional(),
      }),
    )
    .optional()
    .nullable(),
  defaultWebhookEnabled: z.boolean().optional(),

  // Default sprint settings (system-wide defaults for new projects)
  defaultSprintDuration: z.number().int().min(1).max(90).optional(),
  defaultAutoCarryOver: z.boolean().optional(),
  defaultSprintStartTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Invalid time format (HH:mm)')
    .optional(),
  defaultSprintEndTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Invalid time format (HH:mm)')
    .optional(),
})

/**
 * GET /api/admin/settings
 * Fetch system settings (creates defaults if none exist)
 * Requires system admin
 */
export async function GET() {
  try {
    await requireSystemAdmin()

    const uploadSettings = await getSystemSettings()
    const emailSettings = await getEmailSettings()

    return NextResponse.json({
      ...uploadSettings,
      ...emailSettings,
    })
  } catch (error) {
    return handleApiError(error, 'fetch system settings')
  }
}

/**
 * PATCH /api/admin/settings
 * Update system settings
 * Requires system admin
 */
export async function PATCH(request: Request) {
  try {
    const user = await requireSystemAdmin()

    const body = await request.json()
    const parseResult = UpdateSettingsSchema.safeParse(body)

    if (!parseResult.success) {
      return validationError(parseResult)
    }

    const updates = parseResult.data
    const updateData: Record<string, unknown> = {
      updatedBy: user.id,
    }

    // Branding updates
    if (updates.appName !== undefined) {
      updateData.appName = updates.appName
    }
    if (updates.logoMode !== undefined) {
      updateData.logoMode = updates.logoMode
    }
    if (updates.logoLetter !== undefined) {
      updateData.logoLetter = updates.logoLetter
    }
    if (updates.logoGradientFrom !== undefined) {
      updateData.logoGradientFrom = updates.logoGradientFrom
    }
    if (updates.logoGradientTo !== undefined) {
      updateData.logoGradientTo = updates.logoGradientTo
    }

    // Apply numeric updates
    if (updates.maxImageSizeMB !== undefined) {
      updateData.maxImageSizeMB = updates.maxImageSizeMB
    }
    if (updates.maxVideoSizeMB !== undefined) {
      updateData.maxVideoSizeMB = updates.maxVideoSizeMB
    }
    if (updates.maxDocumentSizeMB !== undefined) {
      updateData.maxDocumentSizeMB = updates.maxDocumentSizeMB
    }
    if (updates.maxAttachmentsPerTicket !== undefined) {
      updateData.maxAttachmentsPerTicket = updates.maxAttachmentsPerTicket
    }

    // Array fields stored as native JSON in PostgreSQL
    if (updates.allowedImageTypes !== undefined) {
      updateData.allowedImageTypes = updates.allowedImageTypes
    }
    if (updates.allowedVideoTypes !== undefined) {
      updateData.allowedVideoTypes = updates.allowedVideoTypes
    }
    if (updates.allowedDocumentTypes !== undefined) {
      updateData.allowedDocumentTypes = updates.allowedDocumentTypes
    }

    // Board settings
    if (updates.showAddColumnButton !== undefined) {
      updateData.showAddColumnButton = updates.showAddColumnButton
    }
    if (updates.storyPointScale !== undefined) {
      updateData.storyPointScale = updates.storyPointScale
    }

    // Chat settings
    if (updates.claudeCliChatEnabled !== undefined) {
      updateData.claudeCliChatEnabled = updates.claudeCliChatEnabled
    }

    // Email settings
    if (updates.emailEnabled !== undefined) {
      updateData.emailEnabled = updates.emailEnabled
    }
    if (updates.emailProvider !== undefined) {
      updateData.emailProvider = updates.emailProvider
    }
    if (updates.emailFromAddress !== undefined) {
      updateData.emailFromAddress = updates.emailFromAddress
    }
    if (updates.emailFromName !== undefined) {
      updateData.emailFromName = updates.emailFromName
    }
    if (updates.smtpHost !== undefined) {
      updateData.smtpHost = updates.smtpHost
    }
    if (updates.smtpPort !== undefined) {
      updateData.smtpPort = updates.smtpPort
    }
    if (updates.smtpUsername !== undefined) {
      updateData.smtpUsername = updates.smtpUsername
    }
    if (updates.smtpSecure !== undefined) {
      updateData.smtpSecure = updates.smtpSecure
    }
    if (updates.emailPasswordReset !== undefined) {
      updateData.emailPasswordReset = updates.emailPasswordReset
    }
    if (updates.emailWelcome !== undefined) {
      updateData.emailWelcome = updates.emailWelcome
    }
    if (updates.emailVerification !== undefined) {
      updateData.emailVerification = updates.emailVerification
    }
    if (updates.emailInvitations !== undefined) {
      updateData.emailInvitations = updates.emailInvitations
    }

    // Repository configuration
    if (updates.canonicalRepoUrl !== undefined) {
      updateData.canonicalRepoUrl = updates.canonicalRepoUrl
    }
    if (updates.repoHostingProvider !== undefined) {
      updateData.repoHostingProvider = updates.repoHostingProvider
    }
    if (updates.forkRepoUrl !== undefined) {
      updateData.forkRepoUrl = updates.forkRepoUrl
    }

    // Agent configuration defaults
    if (updates.defaultBranchTemplate !== undefined) {
      updateData.defaultBranchTemplate = updates.defaultBranchTemplate
    }
    if (updates.defaultAgentGuidance !== undefined) {
      updateData.defaultAgentGuidance = updates.defaultAgentGuidance
    }

    // Default project settings
    if (updates.defaultCommitPatterns !== undefined) {
      updateData.defaultCommitPatterns = updates.defaultCommitPatterns ?? Prisma.DbNull
    }
    if (updates.defaultEnvironmentBranches !== undefined) {
      updateData.defaultEnvironmentBranches = updates.defaultEnvironmentBranches ?? Prisma.DbNull
    }
    if (updates.defaultWebhookEnabled !== undefined) {
      updateData.defaultWebhookEnabled = updates.defaultWebhookEnabled
    }

    // Default sprint settings
    if (updates.defaultSprintDuration !== undefined) {
      updateData.defaultSprintDuration = updates.defaultSprintDuration
    }
    if (updates.defaultAutoCarryOver !== undefined) {
      updateData.defaultAutoCarryOver = updates.defaultAutoCarryOver
    }
    if (updates.defaultSprintStartTime !== undefined) {
      updateData.defaultSprintStartTime = updates.defaultSprintStartTime
    }
    if (updates.defaultSprintEndTime !== undefined) {
      updateData.defaultSprintEndTime = updates.defaultSprintEndTime
    }

    // Creates the row first if settings don't exist yet
    await updateSystemSettingsRow(updateData)

    // Emit branding event if any branding field was updated
    const hasBrandingUpdate =
      updates.appName !== undefined ||
      updates.logoMode !== undefined ||
      updates.logoLetter !== undefined ||
      updates.logoGradientFrom !== undefined ||
      updates.logoGradientTo !== undefined

    if (hasBrandingUpdate) {
      const tabId = request.headers.get('x-tab-id') || undefined
      projectEvents.emitBrandingEvent({
        type: 'branding.updated',
        userId: user.id,
        tabId,
        timestamp: Date.now(),
      })
    }

    // Return the updated settings with parsed arrays
    const uploadSettings = await getSystemSettings()
    const emailSettings = await getEmailSettings()
    return NextResponse.json({
      ...uploadSettings,
      ...emailSettings,
    })
  } catch (error) {
    return handleApiError(error, 'update system settings')
  }
}
