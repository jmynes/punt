/**
 * Database import utilities
 *
 * Imports data from a database export, wiping existing data first.
 * All operations run in a transaction for atomicity.
 * Supports ZIP archives with files and plain JSON.
 */

import JSZip from 'jszip'
import {
  type InvitationRole,
  type InvitationStatus,
  type LinkType,
  Prisma,
  type SprintEntryType,
  type SprintExitStatus,
  type SprintStatus,
  type TicketPriority,
  type TicketType,
} from '@/generated/prisma/client'
import { type BackupFileKind, backupFileSegments } from '@/lib/backup-files'
import { storedFormOfAnthropicKey } from '@/lib/chat/anthropic-key'
import { decrypt } from '@/lib/crypto'
import { ensureCustomIndexes } from '@/lib/custom-indexes'
import { db } from '@/lib/db'
import { logger } from '@/lib/logger'
import { repairOwnerRoles } from '@/lib/permissions/repair-owner-role'
import {
  type AnyDatabaseExport,
  AnyDatabaseExportSchema,
  type DatabaseExport,
  type EncryptedDatabaseExport,
  EXPORT_VERSION,
  type ExportData,
  ExportDataSchema,
  type ExportOptionsType,
} from '@/lib/schemas/database-export'
import { getUploadRoot } from '@/lib/serve-upload'
import { backfillSprintNumbers } from '@/lib/sprint-number'
import { storedUploadUrl } from '@/lib/stored-uploads'
import { syncTicketNumberCounter } from '@/lib/ticket-number'
import { placeTickets } from '@/lib/ticket-positions'
import { decryptTotpSecret, reencryptTotpSecret } from '@/lib/totp'
import { backfillUploadRecords, markUploadRecordsBackfilled } from '@/lib/upload-backfill'
import { isStoredUploadPath } from '@/lib/upload-paths'
import { getFileStorage } from '@/lib/upload-storage'

export interface ImportResult {
  success: boolean
  counts: {
    users: number
    projects: number
    roles: number
    columns: number
    labels: number
    sprints: number
    projectMembers: number
    projectSprintSettings: number
    tickets: number
    ticketLinks: number
    ticketWatchers: number
    comments: number
    ticketEdits: number
    ticketActivities: number
    attachments: number
    ticketSprintHistory: number
    invitations: number
    agents: number
    deletedUsers: number
  }
  files: {
    attachmentsRestored: number
    attachmentsMissing: number
    avatarsRestored: number
    avatarsMissing: number
    /** Stored files that are not attachments: images embedded in descriptions and comments */
    uploadsRestored: number
    uploadsMissing: number
    /** The custom logo the settings name was written from the backup */
    logoRestored: boolean
    /**
     * The settings named a custom logo whose file is neither in the backup
     * nor on this server (or is not a place a logo can be): the logo setting
     * was reset to the default logo instead of pointing at nothing
     */
    logoMissing: boolean
    missingFiles: string[]
    /**
     * Files the backup names that were not written because the name is not
     * one a stored upload or avatar can have (see `backupFileSegments`)
     */
    rejectedFiles: string[]
  }
  twoFactorResets: string[]
}

export interface ImportError {
  success: false
  error: string
}

interface ParsedBackup {
  data: ExportData
  options?: ExportOptionsType
  exportedAt: string
}

/**
 * Extracts and parses backup.json from a ZIP buffer
 */
async function extractBackupJsonFromZip(
  zipBuffer: Buffer,
  password?: string,
): Promise<{ success: true; parsed: ParsedBackup } | ImportError> {
  if (!endsWithZipDirectory(zipBuffer)) {
    return { success: false, error: DAMAGED_BACKUP }
  }

  let backupJson: string
  try {
    // checkCRC32: every entry is read and compared with its checksum now, so
    // a file damaged anywhere is refused before anything is replaced
    const zip = await JSZip.loadAsync(zipBuffer, { checkCRC32: true })
    const backupEntry = zip.file('backup.json')
    if (!backupEntry) {
      return { success: false, error: 'backup.json not found in ZIP archive' }
    }
    backupJson = await backupEntry.async('string')
  } catch {
    // JSZip throws for an archive it cannot read ("Corrupted zip: can't find
    // end of central directory", a failed checksum, ...): the file is at
    // fault, not the server
    return { success: false, error: DAMAGED_BACKUP }
  }

  return parseBackupJson(backupJson, password)
}

/** What an import answers for a file that is not a whole ZIP archive. */
export const DAMAGED_BACKUP =
  'The backup file is damaged or incomplete. Download it again or use another copy.'

/** What an import answers for a file with nothing in it. */
export const EMPTY_BACKUP = 'The backup file is empty.'

/** The fixed part of a ZIP "end of central directory" record, and its signature. */
const ZIP_END_RECORD_SIZE = 22
const ZIP_END_SIGNATURE = Buffer.from([0x50, 0x4b, 0x05, 0x06])

/**
 * Whether a buffer ends with a ZIP end-of-central-directory record, as every
 * whole archive does: the record, its comment, and nothing after it.
 *
 * A download that was cut short has no such record. A file with other data
 * after the archive has one, and JSZip would read the archive and ignore the
 * rest; such a file is not the one the export wrote, so it is refused too.
 */
export function endsWithZipDirectory(buffer: Buffer): boolean {
  const position = buffer.lastIndexOf(ZIP_END_SIGNATURE)
  if (position < 0 || position + ZIP_END_RECORD_SIZE > buffer.length) return false
  const commentLength = buffer.readUInt16LE(position + ZIP_END_RECORD_SIZE - 2)
  return position + ZIP_END_RECORD_SIZE + commentLength === buffer.length
}

// Maximum size for backup JSON to prevent memory exhaustion attacks
// 500MB should be plenty for most backups while preventing DoS
const MAX_BACKUP_JSON_SIZE = 500 * 1024 * 1024

/**
 * Parses and validates backup JSON content
 */
function parseBackupJson(
  content: string,
  password?: string,
): { success: true; parsed: ParsedBackup } | ImportError {
  // Security: Prevent memory exhaustion from oversized JSON
  if (content.length > MAX_BACKUP_JSON_SIZE) {
    return { success: false, error: 'Backup file too large (max 500MB)' }
  }

  let parsed: unknown

  try {
    parsed = JSON.parse(content)
  } catch {
    return { success: false, error: 'Invalid JSON format' }
  }

  // Validate basic structure
  const result = AnyDatabaseExportSchema.safeParse(parsed)
  if (!result.success) {
    return { success: false, error: 'Invalid export file structure' }
  }

  const exportFile = result.data as AnyDatabaseExport

  // Check version compatibility
  const COMPATIBLE_VERSIONS = ['1.0.0', '1.1.0', '1.2.0', '1.3.0', EXPORT_VERSION]
  if (!COMPATIBLE_VERSIONS.includes(exportFile.version)) {
    return {
      success: false,
      error: `Incompatible export version: ${exportFile.version}. Expected one of: ${COMPATIBLE_VERSIONS.join(', ')}`,
    }
  }

  // Handle encrypted exports
  if (exportFile.encrypted) {
    if (!password) {
      return { success: false, error: 'This backup is encrypted. Please provide the password.' }
    }

    const encrypted = exportFile as EncryptedDatabaseExport

    let decryptedJson: string
    try {
      decryptedJson = decrypt(
        {
          ciphertext: encrypted.ciphertext,
          salt: encrypted.salt,
          iv: encrypted.iv,
          authTag: encrypted.authTag,
        },
        password,
      )
    } catch {
      return { success: false, error: 'Incorrect password or corrupted data' }
    }

    let decryptedData: unknown
    try {
      decryptedData = JSON.parse(decryptedJson)
    } catch {
      return { success: false, error: 'Decrypted data is not valid JSON' }
    }

    // Validate decrypted data
    const dataResult = ExportDataSchema.safeParse(decryptedData)
    if (!dataResult.success) {
      const paths = dataResult.error.issues
        .slice(0, 5)
        .map((i) => i.path.join('.'))
        .join(', ')
      return {
        success: false,
        error: `Decrypted data has invalid structure: ${paths}`,
      }
    }

    return {
      success: true,
      parsed: {
        data: dataResult.data,
        options: encrypted.options,
        exportedAt: encrypted.exportedAt,
      },
    }
  }

  // Non-encrypted export
  const unencrypted = exportFile as DatabaseExport
  return {
    success: true,
    parsed: {
      data: unencrypted.data,
      options: unencrypted.options,
      exportedAt: unencrypted.exportedAt,
    },
  }
}

/**
 * Determines if content is a ZIP file (by magic bytes)
 */
export function isZipFile(buffer: Buffer): boolean {
  // ZIP magic bytes: 50 4B 03 04
  return (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04
  )
}

/**
 * Describe the accounts of a backup whose usernames or email addresses differ
 * only in case, or null when there are none.
 *
 * The database keeps both unique regardless of case (see
 * `src/lib/custom-indexes.ts`). A backup from an install that predates those
 * indexes can hold such a pair, and importing it would fail on the second
 * account, after the transaction had already wiped the existing data.
 */
export function describeCaseCollisions(
  users: ReadonlyArray<{ username: string; email?: string | null }>,
): string | null {
  const collisions = (values: string[]) => {
    const groups = new Map<string, string[]>()
    for (const value of values) {
      const key = value.toLowerCase()
      groups.set(key, [...(groups.get(key) ?? []), value])
    }
    return [...groups.values()].filter((group) => group.length > 1)
  }

  const usernames = collisions(users.map((user) => user.username))
  if (usernames.length > 0) {
    return `This backup has accounts whose usernames differ only in case (${usernames
      .map((group) => group.join(', '))
      .join('; ')}). Rename one of each in the system it came from and export again.`
  }
  const emails = collisions(users.flatMap((user) => (user.email ? [user.email] : [])))
  if (emails.length > 0) {
    return `This backup has accounts whose email addresses differ only in case (${emails
      .map((group) => group.join(', '))
      .join('; ')}). Change one of each in the system it came from and export again.`
  }
  return null
}

/**
 * Parses the export file content (ZIP or JSON)
 */
export async function parseExportFile(
  content: string | Buffer,
  password?: string,
): Promise<
  | {
      success: true
      data: ExportData
      options?: ExportOptionsType
      exportedAt: string
      isZip: boolean
      zipBuffer?: Buffer
    }
  | ImportError
> {
  // Convert string to buffer if needed
  const buffer = typeof content === 'string' ? Buffer.from(content, 'utf8') : content

  if (buffer.length === 0) return { success: false, error: EMPTY_BACKUP }

  // Check if it's a ZIP file
  if (isZipFile(buffer)) {
    const result = await extractBackupJsonFromZip(buffer, password)
    if (!result.success) return result
    const collision = describeCaseCollisions(result.parsed.data.users)
    if (collision) return { success: false, error: collision }
    return {
      success: true,
      data: result.parsed.data,
      options: result.parsed.options,
      exportedAt: result.parsed.exportedAt,
      isZip: true,
      zipBuffer: buffer,
    }
  }

  // Plain JSON
  const jsonContent = typeof content === 'string' ? content : content.toString('utf8')
  const result = parseBackupJson(jsonContent, password)
  if (!result.success) return result
  const collision = describeCaseCollisions(result.parsed.data.users)
  if (collision) return { success: false, error: collision }
  return {
    success: true,
    data: result.parsed.data,
    options: result.parsed.options,
    exportedAt: result.parsed.exportedAt,
    isZip: false,
  }
}

/**
 * Checks if an export file is encrypted
 */
export function isExportEncrypted(content: string | Buffer): boolean {
  try {
    const buffer = typeof content === 'string' ? Buffer.from(content, 'utf8') : content

    // For ZIP files, we'd need to extract and check - return false for now
    // The UI will detect encryption after parsing
    if (isZipFile(buffer)) {
      return false // Will be detected during actual parsing
    }

    const parsed = JSON.parse(buffer.toString('utf8'))
    return parsed?.encrypted === true
  } catch {
    return false
  }
}

/**
 * Restores the files of a backup to the uploads directory: the ones a ZIP
 * archive carries, and the custom logo (which a backup without files names
 * too). A file whose URL is not one `backupFileSegments` accepts is skipped
 * and listed in `rejectedFiles`.
 *
 * What is written is decided by the rows of the backup, never by the names
 * of the archive's entries: an entry no row names is not looked at.
 */
async function restoreFiles(
  zipBuffer: Buffer | undefined,
  data: ExportData,
  options?: ExportOptionsType,
): Promise<ImportResult['files']> {
  const result: ImportResult['files'] = {
    attachmentsRestored: 0,
    attachmentsMissing: 0,
    avatarsRestored: 0,
    avatarsMissing: 0,
    uploadsRestored: 0,
    uploadsMissing: 0,
    logoRestored: false,
    logoMissing: false,
    missingFiles: [],
    rejectedFiles: [],
  }

  const fileMap = new Map<string, JSZip.JSZipObject>()

  // Build map of files in the ZIP
  if (zipBuffer) {
    const zip = await JSZip.loadAsync(zipBuffer)
    zip.forEach((relativePath, file) => {
      if (relativePath.startsWith('files/') && !file.dir) {
        // Map to URL path (files/uploads/foo.jpg -> /uploads/foo.jpg)
        const urlPath = relativePath.replace(/^files/, '')
        fileMap.set(urlPath, file)
      }
    })
  }

  const storage = getFileStorage()
  const uploadRoot = getUploadRoot()

  /** Write one file of the archive; says whether it was restored, missing or refused. */
  const restore = async (
    url: string,
    kind: BackupFileKind,
  ): Promise<'restored' | 'missing' | 'rejected'> => {
    const destination = backupFileSegments(url, kind)
    if (!destination) {
      result.rejectedFiles.push(url)
      return 'rejected'
    }
    const zipFile = fileMap.get(url)
    if (!zipFile) {
      result.missingFiles.push(url)
      return 'missing'
    }
    try {
      const fileBuffer = await zipFile.async('nodebuffer')
      const directory = storage.join(uploadRoot, ...destination.slice(0, -1))
      await storage.ensureDirectoryExists(directory)
      await storage.writeFile(
        storage.join(directory, destination[destination.length - 1]),
        fileBuffer,
      )
      return 'restored'
    } catch (_err) {
      result.missingFiles.push(url)
      return 'missing'
    }
  }

  // Restore uploaded files: the attachments, then every other recorded upload
  // (images embedded in descriptions and comments)
  if (zipBuffer && options?.includeAttachments) {
    const handled = new Set<string>()
    for (const attachment of data.attachments) {
      if (!attachment.url) continue
      handled.add(attachment.url)
      const outcome = await restore(attachment.url, 'upload')
      if (outcome === 'restored') result.attachmentsRestored++
      if (outcome === 'missing') result.attachmentsMissing++
    }
    for (const upload of data.uploads ?? []) {
      const url = storedUploadUrl(upload.path)
      if (handled.has(url)) continue
      handled.add(url)
      const outcome = await restore(url, 'upload')
      if (outcome === 'restored') result.uploadsRestored++
      if (outcome === 'missing') result.uploadsMissing++
    }
  }

  // Restore avatar files
  if (zipBuffer && options?.includeAvatars) {
    for (const user of data.users) {
      if (!user.avatar) continue
      const outcome = await restore(user.avatar, 'avatar')
      if (outcome === 'restored') result.avatarsRestored++
      if (outcome === 'missing') result.avatarsMissing++
    }
  }

  // The custom logo. Every archive written since the logo was included has
  // its file; an older archive and a JSON backup name it without carrying it.
  // Then the file this server already has is the logo (a restore in place),
  // and only a logo that is nowhere counts as missing.
  const logoUrl = data.systemSettings?.logoUrl
  if (logoUrl) {
    const destination = backupFileSegments(logoUrl, 'logo')
    if (!destination) {
      result.rejectedFiles.push(logoUrl)
      result.logoMissing = true
    } else if (fileMap.has(logoUrl)) {
      const outcome = await restore(logoUrl, 'logo')
      result.logoRestored = outcome === 'restored'
      result.logoMissing = outcome !== 'restored'
    } else if (!(await storage.stat(storage.join(uploadRoot, ...destination)))) {
      result.missingFiles.push(logoUrl)
      result.logoMissing = true
    }
  }

  return result
}

/**
 * Show the default logo when the imported settings name a custom logo that
 * is not there: a setting that points at a missing file is a broken image on
 * every page, the login page included.
 */
async function resetMissingLogo(): Promise<void> {
  const settings = await db.systemSettings.findUnique({
    where: { id: 'system-settings' },
    select: { logoMode: true },
  })
  if (!settings) return
  await db.systemSettings.update({
    where: { id: 'system-settings' },
    data: { logoUrl: null, logoMode: settings.logoMode === 'custom' ? 'default' : undefined },
    select: { id: true },
  })
}

/**
 * Deletes all data from the database in reverse FK order
 */
async function wipeDatabase(tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) {
  // Safely delete from tables that may not exist yet (added in later schema versions).
  // Uses PL/pgSQL exception handling so a missing table doesn't abort the transaction.
  const safeDeleteAll = (table: string) =>
    tx.$executeRawUnsafe(`
      DO $$ BEGIN
        DELETE FROM "${table}";
      EXCEPTION WHEN undefined_table THEN NULL;
      END $$
    `)

  // Delete in reverse FK order to avoid constraint violations
  await safeDeleteAll('ChatMessage')
  await safeDeleteAll('ChatSession')
  await tx.ticketSprintHistory.deleteMany()
  await tx.attachment.deleteMany()
  // Who may read which stored file: rebuilt for the imported data below
  await safeDeleteAll('Upload')
  await tx.ticketActivity.deleteMany()
  await tx.ticketEdit.deleteMany()
  await tx.comment.deleteMany()
  await tx.ticketWatcher.deleteMany()
  await tx.ticketLink.deleteMany()
  await tx.ticket.deleteMany()
  await safeDeleteAll('Agent')
  await tx.projectSprintSettings.deleteMany()
  await tx.projectMember.deleteMany()
  await tx.sprint.deleteMany()
  await tx.label.deleteMany()
  await tx.column.deleteMany()
  await tx.role.deleteMany()
  await tx.invitation.deleteMany()
  await tx.project.deleteMany()
  // Clean up auth tokens
  await tx.passwordResetToken.deleteMany()
  await tx.emailVerificationToken.deleteMany()
  await tx.session.deleteMany()
  await tx.account.deleteMany()
  await tx.user.deleteMany()
  await safeDeleteAll('DeletedUser')
  // Keep SystemSettings - we'll update it instead
}

/**
 * Imports data into the database
 * Wipes all existing data first, then imports in FK-safe order
 * If zipBuffer is provided, also restores files
 */
export async function importDatabase(
  data: ExportData,
  options?: { zipBuffer?: Buffer; exportOptions?: ExportOptionsType },
): Promise<ImportResult> {
  const counts = {
    users: 0,
    projects: 0,
    roles: 0,
    columns: 0,
    labels: 0,
    sprints: 0,
    projectMembers: 0,
    projectSprintSettings: 0,
    tickets: 0,
    ticketLinks: 0,
    ticketWatchers: 0,
    comments: 0,
    ticketEdits: 0,
    ticketActivities: 0,
    attachments: 0,
    ticketSprintHistory: 0,
    invitations: 0,
    agents: 0,
    deletedUsers: 0,
  }

  let files: ImportResult['files'] = {
    attachmentsRestored: 0,
    attachmentsMissing: 0,
    avatarsRestored: 0,
    avatarsMissing: 0,
    uploadsRestored: 0,
    uploadsMissing: 0,
    logoRestored: false,
    logoMissing: false,
    missingFiles: [],
    rejectedFiles: [],
  }

  // Re-encrypt or validate TOTP secrets for portability across servers
  const twoFactorResets: string[] = []
  const bundledAuthSecret = data.serverSecrets?.authSecret
  const usersWithValidatedTotp = data.users.map((user) => {
    if (user.totpEnabled && user.totpSecret) {
      if (bundledAuthSecret) {
        // Export includes the original AUTH_SECRET — re-encrypt with current server's key
        try {
          const reencrypted = reencryptTotpSecret(user.totpSecret, bundledAuthSecret)
          return { ...user, totpSecret: reencrypted }
        } catch {
          twoFactorResets.push(user.username)
          return {
            ...user,
            totpSecret: null,
            totpEnabled: false,
            totpRecoveryCodes: null,
          }
        }
      }
      // No bundled secret — try decrypting with current AUTH_SECRET (legacy behavior)
      try {
        decryptTotpSecret(user.totpSecret)
        return user
      } catch {
        twoFactorResets.push(user.username)
        return {
          ...user,
          totpSecret: null,
          totpEnabled: false,
          totpRecoveryCodes: null,
        }
      }
    }
    return user
  })

  // Strip serverSecrets from data before DB operations
  const { serverSecrets: _, ...dataWithoutSecrets } = data

  // Handle missing files: clear avatar field if file won't be present
  const shouldClearMissingAvatars = options?.exportOptions?.includeAvatars && !options?.zipBuffer
  const dataToImport = {
    ...dataWithoutSecrets,
    users: shouldClearMissingAvatars
      ? usersWithValidatedTotp.map((u) => ({ ...u, avatar: null }))
      : usersWithValidatedTotp,
  }

  // Use a transaction with a long timeout (2 minutes) for large imports
  await db.$transaction(
    async (tx) => {
      // Check which optional columns exist in the database to handle schema differences.
      // This lets us safely import exports from newer/older versions without P2022 errors.
      const columnCheck = await tx.$queryRaw<{ column_name: string }[]>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name IN ('User', 'Project', 'Ticket', 'SystemSettings', 'ProjectSprintSettings')
      `
      const existingColumns = new Set(columnCheck.map((c) => c.column_name))

      // Step 1: Wipe existing data
      await wipeDatabase(tx)

      // Step 2: Import SystemSettings (upsert)
      if (dataToImport.systemSettings) {
        const {
          defaultRolePermissions,
          showAddColumnButton: ssShowAddCol,
          storyPointScale: ssStoryPointScale,
          claudeCliChatEnabled,
          canonicalRepoUrl,
          repoHostingProvider,
          forkRepoUrl,
          defaultBranchTemplate,
          defaultAgentGuidance,
          defaultSprintDuration,
          defaultAutoCarryOver,
          defaultSprintStartTime,
          defaultSprintEndTime,
          ...settingsRest
        } = dataToImport.systemSettings
        const settingsData: Record<string, unknown> = {
          ...settingsRest,
          updatedAt: new Date(dataToImport.systemSettings.updatedAt),
          defaultRolePermissions: defaultRolePermissions
            ? (defaultRolePermissions as Prisma.InputJsonValue)
            : Prisma.DbNull,
        }
        // Only include fields that exist in the current database schema
        if (existingColumns.has('showAddColumnButton'))
          settingsData.showAddColumnButton = ssShowAddCol
        if (existingColumns.has('storyPointScale')) settingsData.storyPointScale = ssStoryPointScale
        // Off unless the backup says on, whatever this server had
        if (existingColumns.has('claudeCliChatEnabled'))
          settingsData.claudeCliChatEnabled = claudeCliChatEnabled ?? false
        if (existingColumns.has('canonicalRepoUrl'))
          settingsData.canonicalRepoUrl = canonicalRepoUrl
        if (existingColumns.has('repoHostingProvider'))
          settingsData.repoHostingProvider = repoHostingProvider
        if (existingColumns.has('forkRepoUrl')) settingsData.forkRepoUrl = forkRepoUrl
        if (existingColumns.has('defaultBranchTemplate'))
          settingsData.defaultBranchTemplate = defaultBranchTemplate
        if (existingColumns.has('defaultAgentGuidance'))
          settingsData.defaultAgentGuidance = defaultAgentGuidance
        if (existingColumns.has('defaultSprintDuration'))
          settingsData.defaultSprintDuration = defaultSprintDuration
        if (existingColumns.has('defaultAutoCarryOver'))
          settingsData.defaultAutoCarryOver = defaultAutoCarryOver
        if (existingColumns.has('defaultSprintStartTime'))
          settingsData.defaultSprintStartTime = defaultSprintStartTime
        if (existingColumns.has('defaultSprintEndTime'))
          settingsData.defaultSprintEndTime = defaultSprintEndTime

        type SettingsUpsertData = Parameters<typeof tx.systemSettings.upsert>[0]['create']
        await tx.systemSettings.upsert({
          where: { id: 'system-settings' },
          create: settingsData as SettingsUpsertData,
          update: settingsData as SettingsUpsertData,
        })
      }

      // Step 3: Import Users
      if (dataToImport.users.length > 0) {
        for (const user of dataToImport.users) {
          // Strip legacy fields and extract Json/optional fields for special handling
          const {
            usernameLower: _ul,
            enabledMcpServers,
            totpRecoveryCodes,
            mcpApiKeyEncrypted,
            mcpApiKeyHint,
            anthropicApiKey,
            chatProvider,
            claudeSessionEncrypted,
            ...userData
          } = user as typeof user & { usernameLower?: string }
          // Build data with conditionally-included fields for schema compatibility.
          // Cast needed because Prisma types assume current schema, but DB may be older.
          const createData: Record<string, unknown> = {
            ...userData,
            totpRecoveryCodes:
              Array.isArray(totpRecoveryCodes) || typeof totpRecoveryCodes === 'string'
                ? totpRecoveryCodes
                : Prisma.DbNull,
            createdAt: new Date(user.createdAt),
            updatedAt: new Date(user.updatedAt),
            lastLoginAt: user.lastLoginAt ? new Date(user.lastLoginAt) : null,
            passwordChangedAt: user.passwordChangedAt ? new Date(user.passwordChangedAt) : null,
            totpLastUsedAt: (user as Record<string, unknown>).totpLastUsedAt
              ? new Date((user as Record<string, unknown>).totpLastUsedAt as string)
              : null,
            emailVerified: user.emailVerified ? new Date(user.emailVerified) : null,
          }
          // Only include fields that exist in the current database schema
          if (existingColumns.has('enabledMcpServers'))
            createData.enabledMcpServers = enabledMcpServers ?? Prisma.DbNull
          if (existingColumns.has('mcpApiKeyEncrypted'))
            createData.mcpApiKeyEncrypted = mcpApiKeyEncrypted
          if (existingColumns.has('mcpApiKeyHint')) createData.mcpApiKeyHint = mcpApiKeyHint
          // A backup from before the key was encrypted holds it in plain text. One
          // encrypted on a server with another secret is kept, but cannot be read
          // here, like the other encrypted credentials: the user enters it again.
          if (existingColumns.has('anthropicApiKey'))
            createData.anthropicApiKey = storedFormOfAnthropicKey(anthropicApiKey)
          if (existingColumns.has('chatProvider')) createData.chatProvider = chatProvider
          if (existingColumns.has('claudeSessionEncrypted'))
            createData.claudeSessionEncrypted = claudeSessionEncrypted

          // Use select:{id:true} to prevent Prisma from generating a RETURNING clause
          // that references columns which may not exist in the database yet.
          await tx.user.create({
            data: createData as Parameters<typeof tx.user.create>[0]['data'],
            select: { id: true },
          })
        }
        counts.users = dataToImport.users.length
      }

      // Step 4: Import Projects
      if (dataToImport.projects.length > 0) {
        for (const project of dataToImport.projects) {
          const {
            environmentBranches,
            commitPatterns,
            showAddColumnButton,
            repositoryUrl,
            repositoryProvider,
            localPath,
            defaultBranch,
            branchTemplate,
            agentGuidance,
            monorepoPath,
            webhookSecret,
            acceptUnsignedWebhooks,
            ...projectData
          } = project
          const projCreateData: Record<string, unknown> = {
            ...projectData,
            createdAt: new Date(project.createdAt),
            updatedAt: new Date(project.updatedAt),
          }
          // Only include fields that exist in the current database schema
          if (existingColumns.has('showAddColumnButton'))
            projCreateData.showAddColumnButton = showAddColumnButton
          if (existingColumns.has('repositoryUrl')) projCreateData.repositoryUrl = repositoryUrl
          if (existingColumns.has('repositoryProvider'))
            projCreateData.repositoryProvider = repositoryProvider
          if (existingColumns.has('localPath')) projCreateData.localPath = localPath
          if (existingColumns.has('defaultBranch')) projCreateData.defaultBranch = defaultBranch
          if (existingColumns.has('branchTemplate')) projCreateData.branchTemplate = branchTemplate
          if (existingColumns.has('agentGuidance')) projCreateData.agentGuidance = agentGuidance
          if (existingColumns.has('monorepoPath')) projCreateData.monorepoPath = monorepoPath
          if (existingColumns.has('webhookSecret')) projCreateData.webhookSecret = webhookSecret
          // An export from before the setting existed has none: the column default (off) applies
          if (existingColumns.has('acceptUnsignedWebhooks') && acceptUnsignedWebhooks !== undefined)
            projCreateData.acceptUnsignedWebhooks = acceptUnsignedWebhooks
          if (existingColumns.has('environmentBranches'))
            projCreateData.environmentBranches = environmentBranches
              ? (environmentBranches as Prisma.InputJsonValue)
              : Prisma.DbNull
          if (existingColumns.has('commitPatterns'))
            projCreateData.commitPatterns = commitPatterns
              ? (commitPatterns as Prisma.InputJsonValue)
              : Prisma.DbNull

          await tx.project.create({
            data: projCreateData as Parameters<typeof tx.project.create>[0]['data'],
            select: { id: true },
          })
        }
        counts.projects = dataToImport.projects.length
      }

      // Step 5: Import Roles
      if (dataToImport.roles.length > 0) {
        for (const role of dataToImport.roles) {
          await tx.role.create({
            data: {
              ...role,
              permissions: role.permissions as Prisma.InputJsonValue,
              createdAt: new Date(role.createdAt),
              updatedAt: new Date(role.updatedAt),
            },
            select: { id: true },
          })
        }
        counts.roles = dataToImport.roles.length
      }

      // Step 6: Import Columns
      if (dataToImport.columns.length > 0) {
        for (const column of dataToImport.columns) {
          await tx.column.create({ data: column, select: { id: true } })
        }
        counts.columns = dataToImport.columns.length
      }

      // Step 7: Import Labels
      if (dataToImport.labels.length > 0) {
        for (const label of dataToImport.labels) {
          await tx.label.create({ data: label, select: { id: true } })
        }
        counts.labels = dataToImport.labels.length
      }

      // Step 8: Import Sprints
      if (dataToImport.sprints.length > 0) {
        for (const sprint of dataToImport.sprints) {
          await tx.sprint.create({
            data: {
              ...sprint,
              status: sprint.status as SprintStatus,
              startDate: sprint.startDate ? new Date(sprint.startDate) : null,
              endDate: sprint.endDate ? new Date(sprint.endDate) : null,
              completedAt: sprint.completedAt ? new Date(sprint.completedAt) : null,
              createdAt: new Date(sprint.createdAt),
              updatedAt: new Date(sprint.updatedAt),
            },
            select: { id: true },
          })
        }
        counts.sprints = dataToImport.sprints.length

        // Backups from before sprint numbering carry no numbers or counter:
        // number those sprints and bring each project's counter up to date.
        for (const project of dataToImport.projects) {
          await backfillSprintNumbers(tx, project.id)
        }
      }

      // Step 9: Import ProjectMembers
      if (dataToImport.projectMembers.length > 0) {
        for (const member of dataToImport.projectMembers) {
          await tx.projectMember.create({
            data: {
              ...member,
              overrides: member.overrides
                ? (member.overrides as Prisma.InputJsonValue)
                : Prisma.DbNull,
              createdAt: new Date(member.createdAt),
              updatedAt: new Date(member.updatedAt),
            },
            select: { id: true },
          })
        }
        counts.projectMembers = dataToImport.projectMembers.length
      }

      // Step 10: Import ProjectSprintSettings
      if (dataToImport.projectSprintSettings.length > 0) {
        for (const settings of dataToImport.projectSprintSettings) {
          const {
            defaultStartTime,
            defaultEndTime,
            storyPointScale: pssStoryPointScale,
            ...sprintSettingsData
          } = settings
          const pssData: Record<string, unknown> = {
            ...sprintSettingsData,
            doneColumnIds: settings.doneColumnIds as Prisma.InputJsonValue,
            createdAt: new Date(settings.createdAt),
            updatedAt: new Date(settings.updatedAt),
          }
          if (existingColumns.has('defaultStartTime')) pssData.defaultStartTime = defaultStartTime
          if (existingColumns.has('defaultEndTime')) pssData.defaultEndTime = defaultEndTime
          if (existingColumns.has('storyPointScale'))
            pssData.storyPointScale = pssStoryPointScale ?? null
          await tx.projectSprintSettings.create({
            data: pssData as Parameters<typeof tx.projectSprintSettings.create>[0]['data'],
            select: { id: true },
          })
        }
        counts.projectSprintSettings = dataToImport.projectSprintSettings.length
      }

      // Step 11: Import Tickets (without labels or parentId first, then link parents)
      // Two-pass approach: parentId is a self-referencing FK, so child tickets
      // must be inserted after their parents. We insert all tickets without
      // parentId first, then update the parent references in a second pass.
      if (dataToImport.tickets.length > 0) {
        for (const ticket of dataToImport.tickets) {
          const { labelIds, parentId, createdByAgentId: _agentId, ...ticketData } = ticket
          await tx.ticket.create({
            data: {
              ...ticketData,
              type: ticketData.type as TicketType,
              priority: ticketData.priority as TicketPriority,
              parentId: null,
              startDate: ticketData.startDate ? new Date(ticketData.startDate) : null,
              dueDate: ticketData.dueDate ? new Date(ticketData.dueDate) : null,
              resolvedAt: ticketData.resolvedAt ? new Date(ticketData.resolvedAt) : null,
              createdAt: new Date(ticketData.createdAt),
              updatedAt: new Date(ticketData.updatedAt),
            },
            select: { id: true },
          })
        }
        counts.tickets = dataToImport.tickets.length

        // Connect parent tickets (second pass for self-referencing FK).
        // `updatedAt` is written with it: an update that leaves it out gets
        // the time of the import, and the ticket would look edited today.
        for (const ticket of dataToImport.tickets) {
          if (ticket.parentId) {
            await tx.ticket.update({
              where: { id: ticket.id },
              data: { parentId: ticket.parentId, updatedAt: new Date(ticket.updatedAt) },
              select: { id: true },
            })
          }
        }

        // Connect ticket labels
        for (const ticket of dataToImport.tickets) {
          if (ticket.labelIds && ticket.labelIds.length > 0) {
            await tx.ticket.update({
              where: { id: ticket.id },
              data: {
                labels: {
                  connect: ticket.labelIds.map((id) => ({ id })),
                },
                updatedAt: new Date(ticket.updatedAt),
              },
              select: { id: true },
            })
          }
        }
      }

      // Every project's ticket counter must be past its highest ticket number,
      // or the next ticket would reuse a number. Backups from before the
      // counter existed do not carry it, and one that does may be behind.
      for (const project of dataToImport.projects) {
        await syncTicketNumberCounter(tx, project.id)
      }

      // Every ticket of a project must have its own rank (`order`). Backups
      // written before that rule can carry ties; renumbering keeps the order
      // the tickets were shown in and leaves a clean backup untouched.
      for (const project of dataToImport.projects) {
        await placeTickets(tx, project.id)
      }

      // Step 12: Import TicketLinks
      if (dataToImport.ticketLinks.length > 0) {
        for (const link of dataToImport.ticketLinks) {
          await tx.ticketLink.create({
            data: {
              ...link,
              linkType: link.linkType as LinkType,
              createdAt: new Date(link.createdAt),
            },
            select: { id: true },
          })
        }
        counts.ticketLinks = dataToImport.ticketLinks.length
      }

      // Step 13: Import TicketWatchers
      if (dataToImport.ticketWatchers.length > 0) {
        for (const watcher of dataToImport.ticketWatchers) {
          await tx.ticketWatcher.create({
            data: {
              ...watcher,
              createdAt: new Date(watcher.createdAt),
            },
            select: { id: true },
          })
        }
        counts.ticketWatchers = dataToImport.ticketWatchers.length
      }

      // Step 14: Import Comments
      if (dataToImport.comments.length > 0) {
        for (const comment of dataToImport.comments) {
          await tx.comment.create({
            data: {
              ...comment,
              createdAt: new Date(comment.createdAt),
              updatedAt: new Date(comment.updatedAt),
            },
            select: { id: true },
          })
        }
        counts.comments = dataToImport.comments.length
      }

      // Step 15: Import TicketEdits
      if (dataToImport.ticketEdits.length > 0) {
        for (const edit of dataToImport.ticketEdits) {
          await tx.ticketEdit.create({
            data: {
              ...edit,
              createdAt: new Date(edit.createdAt),
            },
            select: { id: true },
          })
        }
        counts.ticketEdits = dataToImport.ticketEdits.length
      }

      // Step 15.5: Import TicketActivities
      const ticketActivities = dataToImport.ticketActivities ?? []
      if (ticketActivities.length > 0) {
        for (const activity of ticketActivities) {
          await tx.ticketActivity.create({
            data: {
              ...activity,
              createdAt: new Date(activity.createdAt),
            },
            select: { id: true },
          })
        }
        counts.ticketActivities = ticketActivities.length
      }

      // Step 16: Import Attachments (metadata)
      // Note: If files are missing, we still import metadata but the URL won't resolve
      if (dataToImport.attachments.length > 0) {
        for (const attachment of dataToImport.attachments) {
          await tx.attachment.create({
            data: {
              ...attachment,
              createdAt: new Date(attachment.createdAt),
            },
            select: { id: true },
          })
        }
        counts.attachments = dataToImport.attachments.length
      }

      // Step 17: Import TicketSprintHistory
      if (dataToImport.ticketSprintHistory.length > 0) {
        for (const history of dataToImport.ticketSprintHistory) {
          await tx.ticketSprintHistory.create({
            data: {
              ...history,
              entryType: history.entryType as SprintEntryType,
              exitStatus: (history.exitStatus as SprintExitStatus) ?? null,
              addedAt: new Date(history.addedAt),
              removedAt: history.removedAt ? new Date(history.removedAt) : null,
            },
            select: { id: true },
          })
        }
        counts.ticketSprintHistory = dataToImport.ticketSprintHistory.length
      }

      // Step 18: Import Invitations
      if (dataToImport.invitations.length > 0) {
        for (const invitation of dataToImport.invitations) {
          await tx.invitation.create({
            data: {
              ...invitation,
              role: invitation.role as InvitationRole,
              status: invitation.status as InvitationStatus,
              expiresAt: new Date(invitation.expiresAt),
              createdAt: new Date(invitation.createdAt),
            },
            select: { id: true },
          })
        }
        counts.invitations = dataToImport.invitations.length
      }
      // Step 19: Import Agents (table may not exist in older database schemas)
      const agents = dataToImport.agents ?? []
      if (agents.length > 0) {
        const agentTableExists = await tx.$queryRaw<{ exists: boolean }[]>`
          SELECT EXISTS (
            SELECT FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = 'Agent'
          ) as exists
        `
        if (agentTableExists[0]?.exists) {
          for (const agent of agents) {
            await tx.agent.create({
              data: {
                ...agent,
                createdAt: new Date(agent.createdAt),
                lastActiveAt: agent.lastActiveAt ? new Date(agent.lastActiveAt) : null,
              },
              select: { id: true },
            })
          }
          counts.agents = agents.length

          // Tickets were imported before the agents they point at (step 11):
          // link each to the agent that created it, now that the row exists.
          // An agent the backup does not carry stays unlinked; what the
          // ticket shows about it is in the snapshot columns either way.
          const agentIds = new Set(agents.map((agent) => agent.id))
          for (const ticket of dataToImport.tickets) {
            if (ticket.createdByAgentId && agentIds.has(ticket.createdByAgentId)) {
              await tx.ticket.update({
                where: { id: ticket.id },
                data: {
                  createdByAgentId: ticket.createdByAgentId,
                  updatedAt: new Date(ticket.updatedAt),
                },
                select: { id: true },
              })
            }
          }
        }
      }

      // Step 20: Import the records of deleted accounts. No relations: the
      // comments and history imported above name them by id.
      const deletedUsers = dataToImport.deletedUsers ?? []
      if (deletedUsers.length > 0) {
        await tx.deletedUser.createMany({
          data: deletedUsers.map((record) => ({
            ...record,
            joinedAt: new Date(record.joinedAt),
            deletedAt: new Date(record.deletedAt),
          })),
        })
        counts.deletedUsers = deletedUsers.length
      }

      // A backup of an earlier version can hold projects whose Owner role was
      // renamed: nobody would own them (see repair-owner-role.ts)
      await repairOwnerRoles(tx)

      // Step 21: Upload rows, which decide who may read each stored file.
      // (The table may not exist in a database that has not been pushed yet.)
      const uploadTableExists = await tx.$queryRaw<{ exists: boolean }[]>`
        SELECT EXISTS (
          SELECT FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name = 'Upload'
        ) as exists
      `
      if (uploadTableExists[0]?.exists) {
        if (dataToImport.uploads) {
          // The backup carries them: restore them as they were, and derive
          // nothing. A file the backup has no row for stays without one
          // (system admins only), even if an imported text mentions it.
          const userIds = new Set(dataToImport.users.map((user) => user.id))
          const projectIds = new Set(dataToImport.projects.map((project) => project.id))
          const rows = dataToImport.uploads
            // Only paths a stored upload can have; a row for anything else
            // (a folder, an avatar) would mean nothing to the access check
            .filter((upload) => isStoredUploadPath(upload.path))
            // A row of a project the backup leaves out would break the import
            .filter((upload) => upload.projectId === null || projectIds.has(upload.projectId))
            .map((upload) => ({
              id: upload.id,
              path: upload.path,
              createdAt: new Date(upload.createdAt),
              uploaderId:
                upload.uploaderId && userIds.has(upload.uploaderId) ? upload.uploaderId : null,
              projectId: upload.projectId,
            }))
          for (let start = 0; start < rows.length; start += 1000) {
            await tx.upload.createMany({
              data: rows.slice(start, start + 1000),
              skipDuplicates: true,
            })
          }
        } else {
          // A backup from before uploads were exported: without rows only
          // system admins could open an imported attachment. Derive them from
          // the imported tickets, as for files from before the table existed.
          await backfillUploadRecords(tx)
        }
        if (existingColumns.has('uploadRecordsBackfilledAt')) {
          await markUploadRecordsBackfilled(tx)
        }
      }
    },
    {
      timeout: 120_000, // 2 minute timeout for large imports
    },
  )

  // Restore files after successful database import
  files = await restoreFiles(options?.zipBuffer, data, options?.exportOptions)
  if (files.logoMissing) await resetMissingLogo()

  // The indexes the Prisma schema cannot express (usernames and email
  // addresses unique regardless of case, sprint numbers unique per project).
  // `pnpm db:push` creates them; a database prepared with a plain
  // `prisma db push` and filled by an import would be left without.
  // The import stands without them, so a failure here is logged, not raised.
  try {
    // Its own warning lists the usernames and email addresses that collide,
    // which do not belong in the server log
    const { skipped } = await ensureCustomIndexes(db, { info: () => {}, warn: () => {} })
    for (const { index, duplicates } of skipped) {
      logger.warn(
        `Skipped index ${index} after import: ${duplicates.length} group(s) of accounts differ only in case. Run \`pnpm db:indexes\` to list them.`,
      )
    }
  } catch (error) {
    logger.error(
      'Could not create the custom indexes after import; run `pnpm db:indexes`',
      error instanceof Error ? error : undefined,
    )
  }

  return { success: true, counts, files, twoFactorResets }
}
