import { NextResponse } from 'next/server'
import { z } from 'zod'
import { badRequestError, handleApiError, validationError } from '@/lib/api-utils'
import { requireSystemAdmin } from '@/lib/auth-helpers'
import {
  createDatabaseExport,
  createDatabaseExportZip,
  createEncryptedDatabaseExport,
  generateExportFilename,
} from '@/lib/database-export'
import { db } from '@/lib/db'
import { requireReauth } from '@/lib/reauth'

const ExportRequestSchema = z.object({
  password: z.string().optional(),
  includeAttachments: z.boolean().optional(),
  includeAvatars: z.boolean().optional(),
  includeComments: z.boolean().optional(),
  includeActivities: z.boolean().optional(),
  excludeProjectIds: z.array(z.string()).optional(),
  confirmPassword: z.string().min(1, 'Your password is required to confirm this action'),
  totpCode: z.string().optional(),
  isRecoveryCode: z.boolean().optional(),
})

/**
 * POST /api/admin/database/export
 *
 * Exports the entire database.
 * - If includeAttachments or includeAvatars is true, returns a ZIP file
 * - Otherwise returns JSON
 * - Optionally encrypts data with password if provided
 *
 * Requires system admin.
 */
export async function POST(request: Request) {
  try {
    const user = await requireSystemAdmin()

    // Parse request body
    let body: unknown = {}
    try {
      const text = await request.text()
      if (text) {
        body = JSON.parse(text)
      }
    } catch {
      // Empty body is OK
    }

    const result = ExportRequestSchema.safeParse(body)
    if (!result.success) {
      return validationError(result)
    }

    const {
      password,
      includeAttachments,
      includeAvatars,
      includeComments,
      includeActivities,
      excludeProjectIds,
      confirmPassword,
      totpCode,
      isRecoveryCode,
    } = result.data

    const authError = await requireReauth(request, user, {
      password: confirmPassword,
      totpCode,
      isRecoveryCode,
    })
    if (authError) return authError

    // Require encryption when users have 2FA enabled (secrets need password protection)
    if (!password) {
      const totpUserCount = await db.user.count({ where: { totpEnabled: true } })
      if (totpUserCount > 0) {
        return badRequestError(
          'Encryption password is required when users have 2FA enabled. 2FA secrets must be protected with a password to be portable across servers.',
        )
      }
    }

    const includeFiles = includeAttachments || includeAvatars

    const exportOpts = {
      password,
      includeAttachments,
      includeAvatars,
      includeComments,
      includeActivities,
      excludeProjectIds,
    }

    if (includeFiles) {
      // Create ZIP with files
      const { buffer } = await createDatabaseExportZip(user.id, exportOpts)

      const filename = generateExportFilename(true)

      return new NextResponse(new Uint8Array(buffer), {
        status: 200,
        headers: {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${filename}"`,
        },
      })
    }

    // Create JSON export (no files)
    let exportData: object
    if (password) {
      exportData = await createEncryptedDatabaseExport(user.id, password, exportOpts)
    } else {
      exportData = await createDatabaseExport(user.id, exportOpts)
    }

    // Return as downloadable JSON
    const filename = generateExportFilename(false)
    const json = JSON.stringify(exportData, null, 2)

    return new NextResponse(json, {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    })
  } catch (error) {
    return handleApiError(error, 'export database')
  }
}
