/**
 * Zod validation schemas for database export/import
 *
 * These schemas validate the structure of exported data to ensure
 * it can be safely imported without corrupting the database.
 */

import { z } from 'zod'

// Helper for nullable dates
const nullableDate = z.union([z.string().datetime(), z.null()])

// ============================================================================
// Model schemas (matching Prisma schema)
// ============================================================================

// Helper for JSON fields that may be stored as strings (legacy exports) or native JSON
const jsonOrString = z.union([z.string(), z.array(z.unknown()), z.record(z.string(), z.unknown())])

export const SystemSettingsSchema = z.object({
  id: z.string(),
  updatedAt: z.string().datetime(),
  updatedBy: z.string().nullable(),
  // Branding
  appName: z.string(),
  logoMode: z.string().default('default'),
  logoUrl: z.string().nullable(),
  logoLetter: z.string(),
  logoGradientFrom: z.string(),
  logoGradientTo: z.string(),
  // Upload limits
  maxImageSizeMB: z.number(),
  maxVideoSizeMB: z.number(),
  maxDocumentSizeMB: z.number(),
  maxAttachmentsPerTicket: z.number(),
  // Allowed MIME types (native JSON arrays or legacy strings)
  allowedImageTypes: z.union([z.string(), z.array(z.string())]),
  allowedVideoTypes: z.union([z.string(), z.array(z.string())]),
  allowedDocumentTypes: z.union([z.string(), z.array(z.string())]),
  // Email settings
  emailEnabled: z.boolean(),
  emailProvider: z.string(),
  emailFromAddress: z.string(),
  emailFromName: z.string(),
  smtpHost: z.string(),
  smtpPort: z.number(),
  smtpUsername: z.string(),
  smtpSecure: z.boolean(),
  emailPasswordReset: z.boolean(),
  emailWelcome: z.boolean(),
  emailVerification: z.boolean(),
  emailInvitations: z.boolean(),
  // Board settings
  showAddColumnButton: z.boolean().optional(),
  storyPointScale: z.string().optional(),
  // Chat (optional: absent from older backups)
  claudeCliChatEnabled: z.boolean().optional(),
  // Default role permissions (native JSON or legacy string)
  defaultRolePermissions: z.union([z.string(), z.record(z.string(), z.unknown())]).nullable(),
  // Repository configuration (global defaults)
  canonicalRepoUrl: z.string().nullable().optional(),
  repoHostingProvider: z.string().nullable().optional(),
  forkRepoUrl: z.string().nullable().optional(),
  // Agent configuration (global defaults)
  defaultBranchTemplate: z.string().optional(),
  defaultAgentGuidance: z.string().nullable().optional(),
  // Default sprint settings (system-wide defaults)
  defaultSprintDuration: z.number().int().optional(),
  defaultAutoCarryOver: z.boolean().optional(),
  defaultSprintStartTime: z.string().optional(),
  defaultSprintEndTime: z.string().optional(),
})

export const UserSchema = z.object({
  id: z.string(),
  username: z.string(),
  usernameLower: z.string().nullable().optional(), // Legacy field, ignored on import
  email: z.string().nullable(),
  name: z.string(),
  avatar: z.string().nullable(),
  avatarColor: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  lastLoginAt: nullableDate,
  passwordHash: z.string().nullable(),
  passwordChangedAt: nullableDate,
  emailVerified: nullableDate,
  isSystemAdmin: z.boolean(),
  isActive: z.boolean(),
  mcpApiKey: z.string().nullable(),
  // MCP API key fields (optional for backward compatibility)
  mcpApiKeyEncrypted: z.string().nullable().optional(),
  mcpApiKeyHint: z.string().nullable().optional(),
  // Claude Chat API access (optional for backward compatibility)
  anthropicApiKey: z.string().nullable().optional(),
  chatProvider: z.string().nullable().optional(),
  claudeSessionEncrypted: z.string().nullable().optional(),
  enabledMcpServers: jsonOrString.nullable().optional(),
  // 2FA fields (optional for backward compatibility with pre-1.2.0 exports)
  totpSecret: z.string().nullable().optional(),
  totpEnabled: z.boolean().optional(),
  totpRecoveryCodes: z
    .union([z.string(), z.array(z.string()), z.record(z.string(), z.unknown())])
    .nullable()
    .optional(),
  totpLastUsedAt: nullableDate.optional(),
})

export const ProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  key: z.string(),
  description: z.string().nullable(),
  color: z.string(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  // Board settings (optional for backward compatibility)
  showAddColumnButton: z.boolean().nullable().optional(),
  // Sprint number counter (optional for backward compatibility)
  nextSprintNumber: z.number().int().optional(),
  // Ticket number counter (optional for backward compatibility)
  nextTicketNumber: z.number().int().optional(),
  // Repository integration (optional for backward compatibility)
  repositoryUrl: z.string().nullable().optional(),
  repositoryProvider: z.string().nullable().optional(),
  localPath: z.string().nullable().optional(),
  defaultBranch: z.string().nullable().optional(),
  branchTemplate: z.string().nullable().optional(),
  agentGuidance: z.string().nullable().optional(),
  monorepoPath: z.string().nullable().optional(),
  environmentBranches: jsonOrString.nullable().optional(),
  webhookSecret: z.string().nullable().optional(),
  // Absent in exports from before the setting existed: imported as off
  acceptUnsignedWebhooks: z.boolean().optional(),
  commitPatterns: jsonOrString.nullable().optional(),
})

export const RoleSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string(),
  description: z.string().nullable(),
  permissions: jsonOrString,
  isDefault: z.boolean(),
  position: z.number(),
  projectId: z.string(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})

export const ColumnSchema = z.object({
  id: z.string(),
  name: z.string(),
  icon: z.string().nullable(),
  color: z.string().nullable(),
  order: z.number(),
  projectId: z.string(),
})

export const LabelSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string(),
  projectId: z.string(),
})

export const SprintSchema = z.object({
  id: z.string(),
  name: z.string(),
  // Permanent sprint number (optional for backward compatibility)
  number: z.number().int().nullable().optional(),
  goal: z.string().nullable(),
  startDate: nullableDate,
  endDate: nullableDate,
  budget: z.number().nullable(),
  status: z.string(),
  completedAt: nullableDate,
  completedById: z.string().nullable(),
  // Optional so backups written before deleted accounts were recorded still import
  deletedCompletedById: z.string().nullable().optional(),
  completedTicketCount: z.number().nullable(),
  incompleteTicketCount: z.number().nullable(),
  completedStoryPoints: z.number().nullable(),
  incompleteStoryPoints: z.number().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  projectId: z.string(),
})

export const ProjectMemberSchema = z.object({
  id: z.string(),
  roleId: z.string(),
  overrides: jsonOrString.nullable(),
  userId: z.string(),
  projectId: z.string(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})

export const ProjectSprintSettingsSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  defaultSprintDuration: z.number(),
  autoCarryOverIncomplete: z.boolean(),
  doneColumnIds: jsonOrString,
  // Default times (optional for backward compatibility)
  defaultStartTime: z.string().optional(),
  defaultEndTime: z.string().optional(),
  // Story point scale override (optional for backward compatibility)
  storyPointScale: z.string().nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})

export const TicketSchema = z.object({
  id: z.string(),
  number: z.number(),
  title: z.string(),
  description: z.string().nullable(),
  type: z.string(),
  priority: z.string(),
  order: z.number(),
  storyPoints: z.number().nullable(),
  estimate: z.string().nullable(),
  startDate: nullableDate,
  dueDate: nullableDate,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  resolution: z.string().nullable(),
  resolvedAt: nullableDate.optional(),
  environment: z.string().nullable(),
  affectedVersion: z.string().nullable(),
  fixVersion: z.string().nullable(),
  projectId: z.string(),
  columnId: z.string(),
  assigneeId: z.string().nullable(),
  creatorId: z.string().nullable(),
  deletedCreatorId: z.string().nullable().optional(),
  sprintId: z.string().nullable(),
  isCarriedOver: z.boolean(),
  carriedFromSprintId: z.string().nullable(),
  carriedOverCount: z.number(),
  parentId: z.string().nullable(),
  // Agent attribution (optional for backward compatibility)
  createdByAgentId: z.string().nullable().optional(),
  // Snapshot fields for historical record (persists even if agent is revoked)
  createdByAgentIdSnapshot: z.string().nullable().optional(),
  createdByAgentName: z.string().nullable().optional(),
  createdByAgentOwnerName: z.string().nullable().optional(),
  // Many-to-many label IDs (handled separately)
  labelIds: z.array(z.string()).optional(),
})

export const TicketLinkSchema = z.object({
  id: z.string(),
  linkType: z.string(),
  fromTicketId: z.string(),
  toTicketId: z.string(),
  createdAt: z.string().datetime(),
})

export const TicketWatcherSchema = z.object({
  id: z.string(),
  createdAt: z.string().datetime(),
  ticketId: z.string(),
  userId: z.string(),
})

export const CommentSchema = z.object({
  id: z.string(),
  content: z.string(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  ticketId: z.string(),
  // Null for a comment whose author's account was deleted
  authorId: z.string().nullable(),
  deletedAuthorId: z.string().nullable().optional(),
  // Optional so backups written before these fields were exported still import
  isSystemGenerated: z.boolean().optional(),
  source: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
  agentName: z.string().nullable().optional(),
})

export const TicketEditSchema = z.object({
  id: z.string(),
  field: z.string(),
  oldValue: z.string().nullable(),
  newValue: z.string().nullable(),
  createdAt: z.string().datetime(),
  ticketId: z.string(),
  userId: z.string(),
})

export const TicketActivitySchema = z.object({
  id: z.string(),
  ticketId: z.string(),
  userId: z.string().nullable(),
  deletedUserId: z.string().nullable().optional(),
  action: z.string(),
  field: z.string().nullable(),
  oldValue: z.string().nullable(),
  newValue: z.string().nullable(),
  groupId: z.string().nullable(),
  // Optional so backups written before agent attribution existed still import
  agentId: z.string().nullable().optional(),
  agentName: z.string().nullable().optional(),
  createdAt: z.string().datetime(),
})

export const AttachmentSchema = z.object({
  id: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number(),
  url: z.string(),
  createdAt: z.string().datetime(),
  ticketId: z.string(),
  uploaderId: z.string().nullable(),
  deletedUploaderId: z.string().nullable().optional(),
})

// A stored file and who may read it (src/lib/upload-access.ts): attachments
// and images embedded in descriptions and comments alike
export const UploadSchema = z.object({
  id: z.string(),
  path: z.string(),
  createdAt: z.string().datetime(),
  uploaderId: z.string().nullable(),
  projectId: z.string().nullable(),
})

export const TicketSprintHistorySchema = z.object({
  id: z.string(),
  ticketId: z.string(),
  sprintId: z.string(),
  addedAt: z.string().datetime(),
  removedAt: nullableDate,
  entryType: z.string(),
  exitStatus: z.string().nullable(),
  carriedFromSprintId: z.string().nullable(),
})

export const InvitationSchema = z.object({
  id: z.string(),
  email: z.string(),
  role: z.string(),
  token: z.string(),
  expiresAt: z.string().datetime(),
  status: z.string(),
  createdAt: z.string().datetime(),
  senderId: z.string().nullable(),
  projectId: z.string(),
})

export const AgentSchema = z.object({
  id: z.string(),
  name: z.string(),
  apiKeyHash: z.string(),
  ownerId: z.string(),
  createdAt: z.string().datetime(),
  lastActiveAt: nullableDate,
  isActive: z.boolean(),
})

/** The record of a deleted account (see @/lib/deleted-users). */
export const DeletedUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  username: z.string(),
  email: z.string().nullable(),
  avatarColor: z.string().nullable(),
  joinedAt: z.string().datetime(),
  deletedAt: z.string().datetime(),
  deletedByName: z.string().nullable(),
})

// ============================================================================
// Export data schema
// ============================================================================

export const ExportDataSchema = z.object({
  serverSecrets: z.object({ authSecret: z.string() }).optional(),
  systemSettings: SystemSettingsSchema.nullable(),
  users: z.array(UserSchema),
  projects: z.array(ProjectSchema),
  roles: z.array(RoleSchema),
  columns: z.array(ColumnSchema),
  labels: z.array(LabelSchema),
  sprints: z.array(SprintSchema),
  projectMembers: z.array(ProjectMemberSchema),
  projectSprintSettings: z.array(ProjectSprintSettingsSchema),
  tickets: z.array(TicketSchema),
  ticketLinks: z.array(TicketLinkSchema),
  ticketWatchers: z.array(TicketWatcherSchema),
  comments: z.array(CommentSchema),
  ticketEdits: z.array(TicketEditSchema),
  ticketActivities: z.array(TicketActivitySchema).optional().default([]),
  attachments: z.array(AttachmentSchema),
  // Absent in a backup made before uploads were exported: the import then
  // derives the rows from the imported tickets (upload-backfill.ts). Present,
  // even empty, it is the whole truth and nothing is derived.
  uploads: z.array(UploadSchema).optional(),
  ticketSprintHistory: z.array(TicketSprintHistorySchema),
  invitations: z.array(InvitationSchema),
  agents: z.array(AgentSchema).optional().default([]),
  // Optional so backups written before deleted accounts were recorded still import
  deletedUsers: z.array(DeletedUserSchema).optional().default([]),
})

export type ExportData = z.infer<typeof ExportDataSchema>

// ============================================================================
// Export options schema
// ============================================================================

export const ExportOptionsSchema = z.object({
  includeAttachments: z.boolean().optional(),
  includeAvatars: z.boolean().optional(),
  includeComments: z.boolean().optional(),
  includeActivities: z.boolean().optional(),
  excludeProjectIds: z.array(z.string()).optional(),
})

export type ExportOptionsType = z.infer<typeof ExportOptionsSchema>

// ============================================================================
// Full export file schema
// ============================================================================

export const DatabaseExportSchema = z.object({
  version: z.string(),
  exportedAt: z.string().datetime(),
  exportedBy: z.string(),
  encrypted: z.literal(false),
  options: ExportOptionsSchema.optional(),
  data: ExportDataSchema,
})

export type DatabaseExport = z.infer<typeof DatabaseExportSchema>

// Encrypted version (data is replaced with encryption fields)
export const EncryptedDatabaseExportSchema = z.object({
  version: z.string(),
  exportedAt: z.string().datetime(),
  exportedBy: z.string(),
  encrypted: z.literal(true),
  options: ExportOptionsSchema.optional(),
  ciphertext: z.string(),
  salt: z.string(),
  iv: z.string(),
  authTag: z.string(),
})

export type EncryptedDatabaseExport = z.infer<typeof EncryptedDatabaseExportSchema>

// Union type for parsing either format
export const AnyDatabaseExportSchema = z.union([
  DatabaseExportSchema,
  EncryptedDatabaseExportSchema,
])

export type AnyDatabaseExport = z.infer<typeof AnyDatabaseExportSchema>

// Export version for compatibility checks
export const EXPORT_VERSION = '1.4.0'
