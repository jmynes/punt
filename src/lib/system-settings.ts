/**
 * System settings helper for fetching and managing global configuration.
 * Reads system-wide settings like file upload limits and branding from the database
 * on every call: nothing is cached here, so a change applies to the next request.
 */

import { type BrandingSettings, DEFAULT_BRANDING } from '@/lib/branding'
import { db } from '@/lib/db'
import { logger } from '@/lib/logger'
import {
  DEFAULT_STORY_POINT_SCALE,
  isValidStoryPointScale,
  type StoryPointScale,
} from '@/lib/story-points'

export type { BrandingSettings } from '@/lib/branding'
export { DEFAULT_BRANDING } from '@/lib/branding'

// Default values matching Prisma schema defaults
const DEFAULT_SETTINGS = {
  ...DEFAULT_BRANDING,
  maxImageSizeMB: 10,
  maxVideoSizeMB: 100,
  maxDocumentSizeMB: 25,
  maxAttachmentsPerTicket: 20,
  allowedImageTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
  allowedVideoTypes: ['video/mp4', 'video/webm', 'video/ogg', 'video/quicktime'],
  allowedDocumentTypes: [
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'text/plain',
    'text/csv',
  ],
}

// Supported hosting providers for repository configuration
export type RepoHostingProvider = 'github' | 'gitlab' | 'bitbucket' | 'gitea' | 'codeberg' | 'other'

export interface SystemSettings {
  id: string
  updatedAt: Date
  updatedBy: string | null
  // Branding
  appName: string
  logoMode: string
  logoUrl: string | null
  logoLetter: string
  logoGradientFrom: string
  logoGradientTo: string
  // Upload settings
  maxImageSizeMB: number
  maxVideoSizeMB: number
  maxDocumentSizeMB: number
  maxAttachmentsPerTicket: number
  allowedImageTypes: string[]
  allowedVideoTypes: string[]
  allowedDocumentTypes: string[]
  // Board settings
  showAddColumnButton: boolean
  storyPointScale: StoryPointScale
  // Chat
  claudeCliChatEnabled: boolean
  // Repository configuration
  canonicalRepoUrl: string | null
  repoHostingProvider: RepoHostingProvider | null
  forkRepoUrl: string | null
  // Agent configuration defaults
  defaultBranchTemplate: string
  defaultAgentGuidance: string | null
  // Default project settings (applied to new projects on creation)
  defaultCommitPatterns: unknown[] | null
  defaultEnvironmentBranches: unknown[] | null
  defaultWebhookEnabled: boolean
  // Default sprint settings (system-wide defaults for new projects)
  defaultSprintDuration: number // days (1-90)
  defaultAutoCarryOver: boolean // Auto-carryover incomplete tickets
  defaultSprintStartTime: string // HH:mm format (e.g., "09:00")
  defaultSprintEndTime: string // HH:mm format (e.g., "17:00")
}

export interface UploadConfig {
  allowedTypes: string[]
  maxSizes: {
    image: number // in bytes
    video: number
    document: number
  }
  maxAttachmentsPerTicket: number
}

/**
 * Coerce a Json field value to a string array, with fallback to default.
 * With PostgreSQL native Json, the value is already parsed. Handles both
 * pre-parsed arrays and legacy string values for backwards compatibility.
 */
function coerceJsonArray(value: unknown, fallback: string[], fieldName?: string): string[] {
  if (Array.isArray(value)) {
    return value as string[]
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      if (Array.isArray(parsed)) return parsed
    } catch {
      // fall through to fallback
    }
  }
  logger.warn(
    `System settings JSON field${fieldName ? ` '${fieldName}'` : ''} is not an array, using fallback`,
  )
  return fallback
}

export { coerceJsonArray as _coerceJsonArrayForTesting }

/** Primary key of the singleton SystemSettings row. */
export const SYSTEM_SETTINGS_ID = 'system-settings'

/**
 * Insert the singleton row with schema defaults unless it already exists.
 *
 * Uses INSERT ... ON CONFLICT DO NOTHING, so concurrent callers on a fresh
 * database cannot collide. Do not replace this with `upsert`: Prisma runs that
 * as SELECT-then-INSERT here, and the loser of the race fails with P2002.
 */
async function ensureSystemSettingsRow(): Promise<void> {
  await db.systemSettings.createMany({
    data: [{ id: SYSTEM_SETTINGS_ID }],
    skipDuplicates: true,
  })
}

/**
 * Read the raw singleton SystemSettings row, creating it with defaults if it
 * does not exist yet. Safe to call concurrently.
 */
export async function getOrCreateSystemSettingsRow() {
  const where = { id: SYSTEM_SETTINGS_ID }
  const existing = await db.systemSettings.findUnique({ where })
  if (existing) return existing

  await ensureSystemSettingsRow()
  return db.systemSettings.findUniqueOrThrow({ where })
}

/**
 * Update the singleton SystemSettings row, creating it first if it does not
 * exist yet. Safe to call concurrently.
 */
export async function updateSystemSettingsRow(
  data: Parameters<typeof db.systemSettings.update>[0]['data'],
) {
  await ensureSystemSettingsRow()
  return db.systemSettings.update({ where: { id: SYSTEM_SETTINGS_ID }, data })
}

/**
 * Fetch system settings from database, creating defaults if none exist.
 * Returns parsed settings with MIME type arrays.
 */
export async function getSystemSettings(): Promise<SystemSettings> {
  const settings = await getOrCreateSystemSettingsRow()

  return {
    id: settings.id,
    updatedAt: settings.updatedAt,
    updatedBy: settings.updatedBy,
    // Branding
    appName: settings.appName,
    logoMode: settings.logoMode,
    logoUrl: settings.logoUrl,
    logoLetter: settings.logoLetter,
    logoGradientFrom: settings.logoGradientFrom,
    logoGradientTo: settings.logoGradientTo,
    // Upload settings
    maxImageSizeMB: settings.maxImageSizeMB,
    maxVideoSizeMB: settings.maxVideoSizeMB,
    maxDocumentSizeMB: settings.maxDocumentSizeMB,
    maxAttachmentsPerTicket: settings.maxAttachmentsPerTicket,
    allowedImageTypes: coerceJsonArray(
      settings.allowedImageTypes,
      DEFAULT_SETTINGS.allowedImageTypes,
      'allowedImageTypes',
    ),
    allowedVideoTypes: coerceJsonArray(
      settings.allowedVideoTypes,
      DEFAULT_SETTINGS.allowedVideoTypes,
      'allowedVideoTypes',
    ),
    allowedDocumentTypes: coerceJsonArray(
      settings.allowedDocumentTypes,
      DEFAULT_SETTINGS.allowedDocumentTypes,
      'allowedDocumentTypes',
    ),
    // Board settings
    showAddColumnButton: settings.showAddColumnButton,
    storyPointScale: isValidStoryPointScale(settings.storyPointScale)
      ? settings.storyPointScale
      : DEFAULT_STORY_POINT_SCALE,
    // Chat
    claudeCliChatEnabled: settings.claudeCliChatEnabled,
    // Repository configuration
    canonicalRepoUrl: settings.canonicalRepoUrl,
    repoHostingProvider: settings.repoHostingProvider as RepoHostingProvider | null,
    forkRepoUrl: settings.forkRepoUrl,
    // Agent configuration defaults
    defaultBranchTemplate: settings.defaultBranchTemplate,
    defaultAgentGuidance: settings.defaultAgentGuidance,
    // Default project settings
    defaultCommitPatterns: Array.isArray(settings.defaultCommitPatterns)
      ? settings.defaultCommitPatterns
      : null,
    defaultEnvironmentBranches: Array.isArray(settings.defaultEnvironmentBranches)
      ? settings.defaultEnvironmentBranches
      : null,
    defaultWebhookEnabled: settings.defaultWebhookEnabled,
    // Default sprint settings
    defaultSprintDuration: settings.defaultSprintDuration,
    defaultAutoCarryOver: settings.defaultAutoCarryOver,
    defaultSprintStartTime: settings.defaultSprintStartTime,
    defaultSprintEndTime: settings.defaultSprintEndTime,
  }
}

/**
 * Whether a system admin has switched the Claude CLI chat provider on. Every
 * place that uses, stores or offers it asks here; off unless the row says so.
 */
export async function isClaudeCliChatEnabled(): Promise<boolean> {
  const settings = await db.systemSettings.findUnique({
    where: { id: SYSTEM_SETTINGS_ID },
    select: { claudeCliChatEnabled: true },
  })
  return settings?.claudeCliChatEnabled ?? false
}

/**
 * Fetch branding settings from database.
 * This is a public endpoint (no auth required) for use in header and login page.
 */
export async function getBrandingSettings(): Promise<BrandingSettings> {
  // Find existing settings or return defaults
  const settings = await db.systemSettings.findUnique({
    where: { id: 'system-settings' },
    select: {
      appName: true,
      logoMode: true,
      logoUrl: true,
      logoLetter: true,
      logoGradientFrom: true,
      logoGradientTo: true,
    },
  })

  if (!settings) {
    return { ...DEFAULT_BRANDING }
  }

  return {
    appName: settings.appName,
    logoMode: settings.logoMode as BrandingSettings['logoMode'],
    logoUrl: settings.logoUrl,
    logoLetter: settings.logoLetter,
    logoGradientFrom: settings.logoGradientFrom,
    logoGradientTo: settings.logoGradientTo,
  }
}

/**
 * Get upload configuration for client-side validation.
 * Converts MB limits to bytes and combines all allowed types.
 */
export async function getUploadConfig(): Promise<UploadConfig> {
  const settings = await getSystemSettings()

  return {
    allowedTypes: [
      ...settings.allowedImageTypes,
      ...settings.allowedVideoTypes,
      ...settings.allowedDocumentTypes,
    ],
    maxSizes: {
      image: settings.maxImageSizeMB * 1024 * 1024,
      video: settings.maxVideoSizeMB * 1024 * 1024,
      document: settings.maxDocumentSizeMB * 1024 * 1024,
    },
    maxAttachmentsPerTicket: settings.maxAttachmentsPerTicket,
  }
}

/**
 * Get max file size for a specific MIME type.
 */
export function getMaxSizeForMimeType(mimetype: string, settings: SystemSettings): number {
  if (settings.allowedImageTypes.includes(mimetype)) {
    return settings.maxImageSizeMB * 1024 * 1024
  }
  if (settings.allowedVideoTypes.includes(mimetype)) {
    return settings.maxVideoSizeMB * 1024 * 1024
  }
  // Document or unknown - use document limit
  return settings.maxDocumentSizeMB * 1024 * 1024
}

/**
 * Get file category for a MIME type.
 */
export function getFileCategoryForMimeType(
  mimetype: string,
  settings: SystemSettings,
): 'image' | 'video' | 'document' {
  if (settings.allowedImageTypes.includes(mimetype)) return 'image'
  if (settings.allowedVideoTypes.includes(mimetype)) return 'video'
  return 'document'
}
