/**
 * Database export utilities
 *
 * Exports all database models in a foreign-key safe order
 * that can be imported without constraint violations.
 * Optionally includes uploaded files (attachments, and images embedded in
 * descriptions and comments) and profile pictures in a ZIP archive, which
 * always carries the custom logo too.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import JSZip from 'jszip'
import { type BackupFileKind, backupFileSegments } from '@/lib/backup-files'
import { encrypt } from '@/lib/crypto'
import { db } from '@/lib/db'
import {
  type DatabaseExport,
  type EncryptedDatabaseExport,
  EXPORT_VERSION,
  type ExportData,
} from '@/lib/schemas/database-export'
import { getUploadRoot } from '@/lib/serve-upload'
import { storedUploadUrl } from '@/lib/stored-uploads'

export interface ExportOptions {
  includeAttachments?: boolean
  includeAvatars?: boolean
  includeComments?: boolean
  includeActivities?: boolean
  excludeProjectIds?: string[]
  password?: string
}

export interface FileManifest {
  attachments: Array<{ url: string; exists: boolean }>
  /** Stored files that are not attachments: images embedded in descriptions and comments */
  uploads: Array<{ url: string; exists: boolean }>
  avatars: Array<{ url: string; exists: boolean }>
  /** The custom logo the branding settings name, when they name one */
  logo: { url: string; exists: boolean } | null
}

/**
 * Export all database data in FK-safe order
 *
 * Order is important for import:
 * 1. SystemSettings (no dependencies)
 * 2. Users (no dependencies)
 * 3. Projects (no dependencies)
 * 4. Roles (depends on Projects)
 * 5. Columns (depends on Projects)
 * 6. Labels (depends on Projects)
 * 7. Sprints (depends on Projects, Users for completedBy)
 * 8. ProjectMembers (depends on Users, Projects, Roles)
 * 9. ProjectSprintSettings (depends on Projects)
 * 10. Tickets (depends on Projects, Columns, Users, Sprints, Labels)
 * 11. TicketLinks (depends on Tickets)
 * 12. TicketWatchers (depends on Tickets, Users)
 * 13. Comments (depends on Tickets, Users)
 * 14. TicketEdits (depends on Tickets, Users)
 * 15. TicketActivities (depends on Tickets, Users)
 * 16. Attachments (depends on Tickets, Users)
 * 17. TicketSprintHistory (depends on Tickets, Sprints)
 * 18. Invitations (depends on Projects, Users)
 * 19. Agents (depends on Users)
 * 20. Uploads (depends on Users, Projects): who may read which stored file
 */
export async function exportDatabase(options: ExportOptions = {}): Promise<ExportData> {
  const { includeComments = true, includeActivities = true, excludeProjectIds = [] } = options

  // Build project filter for project-scoped queries
  const projectFilter =
    excludeProjectIds.length > 0 ? { projectId: { notIn: excludeProjectIds } } : {}
  const projectListFilter = excludeProjectIds.length > 0 ? { id: { notIn: excludeProjectIds } } : {}

  // Fetch all data in parallel for efficiency
  const [
    systemSettings,
    users,
    projects,
    roles,
    columns,
    labels,
    sprints,
    projectMembers,
    projectSprintSettings,
    tickets,
    ticketLinks,
    ticketWatchers,
    comments,
    ticketEdits,
    ticketActivities,
    attachments,
    ticketSprintHistory,
    invitations,
    agents,
    deletedUsers,
    uploads,
  ] = await Promise.all([
    db.systemSettings.findUnique({ where: { id: 'system-settings' } }),
    db.user.findMany({
      orderBy: { createdAt: 'asc' },
    }),
    db.project.findMany({
      where: projectListFilter,
      orderBy: { createdAt: 'asc' },
    }),
    db.role.findMany({
      where: projectFilter,
      orderBy: { createdAt: 'asc' },
    }),
    db.column.findMany({
      where: projectFilter,
      orderBy: { order: 'asc' },
    }),
    db.label.findMany({
      where: projectFilter,
      orderBy: { name: 'asc' },
    }),
    db.sprint.findMany({
      where: projectFilter,
      orderBy: { createdAt: 'asc' },
    }),
    db.projectMember.findMany({
      where: projectFilter,
      orderBy: { createdAt: 'asc' },
    }),
    db.projectSprintSettings.findMany({
      where: projectFilter,
    }),
    db.ticket.findMany({
      where: projectFilter,
      include: { labels: { select: { id: true } } },
      orderBy: { createdAt: 'asc' },
    }),
    db.ticketLink.findMany({
      orderBy: { createdAt: 'asc' },
    }),
    db.ticketWatcher.findMany({
      orderBy: { createdAt: 'asc' },
    }),
    includeComments
      ? db.comment.findMany({
          orderBy: { createdAt: 'asc' },
        })
      : Promise.resolve([]),
    db.ticketEdit.findMany({
      orderBy: { createdAt: 'asc' },
    }),
    includeActivities
      ? db.ticketActivity.findMany({
          orderBy: { createdAt: 'asc' },
        })
      : Promise.resolve([]),
    db.attachment.findMany({
      orderBy: { createdAt: 'asc' },
    }),
    db.ticketSprintHistory.findMany({
      orderBy: { addedAt: 'asc' },
    }),
    db.invitation.findMany({
      where: projectFilter,
      orderBy: { createdAt: 'asc' },
    }),
    db.agent.findMany({
      orderBy: { createdAt: 'asc' },
    }),
    // The records of deleted accounts: what comments and history are attributed to
    db.deletedUser.findMany({
      orderBy: { deletedAt: 'asc' },
    }),
    // The files of the exported projects, and the ones that belong to no
    // project (only their uploader reads those)
    db.upload.findMany({
      where:
        excludeProjectIds.length > 0
          ? { OR: [{ projectId: null }, { projectId: { notIn: excludeProjectIds } }] }
          : {},
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
  ])

  // When excluding projects, filter ticket-scoped data by ticket IDs
  const ticketIds = excludeProjectIds.length > 0 ? new Set(tickets.map((t) => t.id)) : null

  const filteredTicketLinks = ticketIds
    ? ticketLinks.filter((tl) => ticketIds.has(tl.fromTicketId) && ticketIds.has(tl.toTicketId))
    : ticketLinks
  const filteredTicketWatchers = ticketIds
    ? ticketWatchers.filter((tw) => ticketIds.has(tw.ticketId))
    : ticketWatchers
  const filteredComments = ticketIds ? comments.filter((c) => ticketIds.has(c.ticketId)) : comments
  const filteredTicketEdits = ticketIds
    ? ticketEdits.filter((te) => ticketIds.has(te.ticketId))
    : ticketEdits
  const filteredTicketActivities = ticketIds
    ? ticketActivities.filter((ta) => ticketIds.has(ta.ticketId))
    : ticketActivities
  const filteredAttachments = ticketIds
    ? attachments.filter((a) => ticketIds.has(a.ticketId))
    : attachments
  const filteredTicketSprintHistory = ticketIds
    ? ticketSprintHistory.filter((tsh) => ticketIds.has(tsh.ticketId))
    : ticketSprintHistory

  // Convert dates to ISO strings and extract label IDs for tickets
  const ticketsWithLabelIds = tickets.map((ticket) => ({
    ...ticket,
    startDate: ticket.startDate?.toISOString() ?? null,
    dueDate: ticket.dueDate?.toISOString() ?? null,
    resolvedAt: ticket.resolvedAt?.toISOString() ?? null,
    createdAt: ticket.createdAt.toISOString(),
    updatedAt: ticket.updatedAt.toISOString(),
    labelIds: ticket.labels.map((l) => l.id),
  }))

  // Remove the labels relation from the ticket objects
  const ticketsForExport = ticketsWithLabelIds.map(({ labels: _, ...ticket }) => ticket)

  // Cast to ExportData - Prisma returns JsonValue for Json fields, but the
  // export schema accepts both native JSON and legacy string formats via passthrough
  return {
    systemSettings: systemSettings
      ? {
          ...systemSettings,
          updatedAt: systemSettings.updatedAt.toISOString(),
        }
      : null,
    users: users.map((u) => ({
      ...u,
      createdAt: u.createdAt.toISOString(),
      updatedAt: u.updatedAt.toISOString(),
      lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
      passwordChangedAt: u.passwordChangedAt?.toISOString() ?? null,
      emailVerified: u.emailVerified?.toISOString() ?? null,
    })),
    projects: projects.map((p) => ({
      ...p,
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
    })),
    roles: roles.map((r) => ({
      ...r,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    })),
    columns,
    labels,
    sprints: sprints.map((s) => ({
      ...s,
      startDate: s.startDate?.toISOString() ?? null,
      endDate: s.endDate?.toISOString() ?? null,
      completedAt: s.completedAt?.toISOString() ?? null,
      createdAt: s.createdAt.toISOString(),
      updatedAt: s.updatedAt.toISOString(),
    })),
    projectMembers: projectMembers.map((pm) => ({
      ...pm,
      createdAt: pm.createdAt.toISOString(),
      updatedAt: pm.updatedAt.toISOString(),
    })),
    projectSprintSettings: projectSprintSettings.map((pss) => ({
      ...pss,
      createdAt: pss.createdAt.toISOString(),
      updatedAt: pss.updatedAt.toISOString(),
    })),
    tickets: ticketsForExport,
    ticketLinks: filteredTicketLinks.map((tl) => ({
      ...tl,
      createdAt: tl.createdAt.toISOString(),
    })),
    ticketWatchers: filteredTicketWatchers.map((tw) => ({
      ...tw,
      createdAt: tw.createdAt.toISOString(),
    })),
    comments: filteredComments.map((c) => ({
      ...c,
      createdAt: c.createdAt.toISOString(),
      updatedAt: c.updatedAt.toISOString(),
    })),
    ticketEdits: filteredTicketEdits.map((te) => ({
      ...te,
      createdAt: te.createdAt.toISOString(),
    })),
    ticketActivities: filteredTicketActivities.map((ta) => ({
      ...ta,
      createdAt: ta.createdAt.toISOString(),
    })),
    attachments: filteredAttachments.map((a) => ({
      ...a,
      createdAt: a.createdAt.toISOString(),
    })),
    ticketSprintHistory: filteredTicketSprintHistory.map((tsh) => ({
      ...tsh,
      addedAt: tsh.addedAt.toISOString(),
      removedAt: tsh.removedAt?.toISOString() ?? null,
    })),
    invitations: invitations.map((inv) => ({
      ...inv,
      expiresAt: inv.expiresAt.toISOString(),
      createdAt: inv.createdAt.toISOString(),
    })),
    agents: agents.map((a) => ({
      ...a,
      createdAt: a.createdAt.toISOString(),
      lastActiveAt: a.lastActiveAt?.toISOString() ?? null,
    })),
    deletedUsers: deletedUsers.map((d) => ({
      ...d,
      joinedAt: d.joinedAt.toISOString(),
      deletedAt: d.deletedAt.toISOString(),
    })),
    // Not since when a file is unreferenced: the server that restores the
    // backup finds that out itself and gives every file the whole grace period
    uploads: uploads.map(({ unreferencedSince: _, ...u }) => ({
      ...u,
      createdAt: u.createdAt.toISOString(),
    })),
  } as ExportData
}

/**
 * The file a URL of the database names, if it is one a backup carries: a
 * stored upload (`/uploads/<name>`) or an avatar (`/uploads/avatars/<name>`).
 * Null for any other URL: nothing outside the uploads directory is ever read
 * into a backup, whatever a row points at.
 */
function backupFilePath(url: string, kind: BackupFileKind): string | null {
  const segments = backupFileSegments(url, kind)
  return segments ? join(getUploadRoot(), ...segments) : null
}

/**
 * Creates the JSON backup content (optionally encrypted)
 */
function createBackupJson(
  data: ExportData,
  userId: string,
  options: ExportOptions,
): DatabaseExport | EncryptedDatabaseExport {
  const baseExport = {
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    exportedBy: userId,
    options: {
      includeAttachments: options.includeAttachments ?? false,
      includeAvatars: options.includeAvatars ?? false,
    },
  }

  if (options.password) {
    // Bundle AUTH_SECRET inside encrypted payload when TOTP users exist
    // so 2FA secrets can be re-encrypted on import to a different server
    const hasTotpUsers = data.users.some((u) => u.totpEnabled && u.totpSecret)
    const dataToEncrypt = hasTotpUsers
      ? { serverSecrets: { authSecret: process.env.AUTH_SECRET ?? '' }, ...data }
      : data
    const dataJson = JSON.stringify(dataToEncrypt)
    const encrypted = encrypt(dataJson, options.password)
    return {
      ...baseExport,
      encrypted: true,
      ...encrypted,
    }
  }

  return {
    ...baseExport,
    encrypted: false,
    data,
  }
}

/**
 * Creates a ZIP archive containing the backup JSON and optionally files
 * Returns a Buffer of the ZIP content
 */
export async function createDatabaseExportZip(
  userId: string,
  options: ExportOptions = {},
): Promise<{ buffer: Buffer; manifest: FileManifest }> {
  const data = await exportDatabase(options)
  const backupJson = createBackupJson(data, userId, options)

  const manifest: FileManifest = {
    attachments: [],
    uploads: [],
    avatars: [],
    logo: null,
  }

  // Create ZIP archive using jszip
  const zip = new JSZip()

  // Add the JSON backup
  zip.file('backup.json', JSON.stringify(backupJson, null, 2))

  /** Add one file to the archive, under `files` + its URL; says whether it was there. */
  const addFile = (url: string, kind: BackupFileKind): boolean => {
    const filePath = backupFilePath(url, kind)
    if (!filePath || !existsSync(filePath)) return false
    zip.file(`files${url}`, readFileSync(filePath))
    return true
  }

  // Add uploaded files if requested: the attachments, then every other
  // recorded upload (images embedded in descriptions and comments)
  if (options.includeAttachments) {
    const added = new Set<string>()
    for (const attachment of data.attachments) {
      if (attachment.url && !added.has(attachment.url)) {
        added.add(attachment.url)
        manifest.attachments.push({
          url: attachment.url,
          exists: addFile(attachment.url, 'upload'),
        })
      }
    }
    for (const upload of data.uploads ?? []) {
      const url = storedUploadUrl(upload.path)
      if (!added.has(url)) {
        added.add(url)
        manifest.uploads.push({ url, exists: addFile(url, 'upload') })
      }
    }
  }

  // Add avatar files if requested
  if (options.includeAvatars) {
    for (const user of data.users) {
      if (user.avatar) {
        manifest.avatars.push({ url: user.avatar, exists: addFile(user.avatar, 'avatar') })
      }
    }
  }

  // The custom logo goes into every archive: it is one small file, and
  // without it a restore on another server shows no logo
  const logoUrl = data.systemSettings?.logoUrl
  if (logoUrl) {
    manifest.logo = { url: logoUrl, exists: addFile(logoUrl, 'logo') }
  }

  // Get the ZIP buffer
  const buffer = await zip.generateAsync({ type: 'nodebuffer' })

  return { buffer, manifest }
}

/**
 * Creates a simple JSON export (no files)
 */
export async function createDatabaseExport(
  userId: string,
  options: ExportOptions = {},
): Promise<DatabaseExport> {
  const data = await exportDatabase(options)

  return {
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    exportedBy: userId,
    encrypted: false,
    data,
  }
}

/**
 * Creates an encrypted JSON export (no files)
 */
export async function createEncryptedDatabaseExport(
  userId: string,
  password: string,
  options: ExportOptions = {},
): Promise<EncryptedDatabaseExport> {
  const data = await exportDatabase({ ...options, password })
  // Bundle AUTH_SECRET inside encrypted payload when TOTP users exist
  const hasTotpUsers = data.users.some((u) => u.totpEnabled && u.totpSecret)
  const dataToEncrypt = hasTotpUsers
    ? { serverSecrets: { authSecret: process.env.AUTH_SECRET ?? '' }, ...data }
    : data
  const dataJson = JSON.stringify(dataToEncrypt)
  const encrypted = encrypt(dataJson, password)

  return {
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    exportedBy: userId,
    encrypted: true,
    ...encrypted,
  }
}

/**
 * Generates a filename for the export
 */
export function generateExportFilename(includeFiles: boolean): string {
  const now = new Date()
  const date = now.toISOString().split('T')[0] // YYYY-MM-DD
  const time = now.toISOString().split('T')[1].split('.')[0].replace(/:/g, '-') // HH-MM-SS
  const extension = includeFiles ? 'zip' : 'json'
  return `punt-backup-${date}_${time}.${extension}`
}
