import path from 'node:path'
import { NextResponse } from 'next/server'
import { handleApiError } from '@/lib/api-utils'
import { requireSystemAdmin } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import type { FileStorage } from '@/lib/file-storage'
import { processLogoImage, sniffRasterImageType } from '@/lib/image-processing'
import { logger } from '@/lib/logger'
import { updateSystemSettingsRow } from '@/lib/system-settings'
import { getFileStorage } from '@/lib/upload-storage'

const ALLOWED_LOGO_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml']
const MAX_LOGO_SIZE = 2 * 1024 * 1024 // 2MB

function generateLogoFilename(isSvg: boolean): string {
  const timestamp = Date.now()
  return `logo-${timestamp}.${isSvg ? 'svg' : 'webp'}`
}

/**
 * Remove the file of a stored logo URL. Only a file inside the branding
 * directory is removed, and a failure is ignored: the file is no longer
 * referenced either way.
 */
async function removeLogoFile(fileStorage: FileStorage, logoUrl: string | null | undefined) {
  if (!logoUrl?.startsWith('/uploads/branding/')) return
  try {
    const brandingDir = fileStorage.join(process.cwd(), 'public', 'uploads', 'branding')
    const logoPath = fileStorage.join(process.cwd(), 'public', logoUrl)

    // Security: Verify resolved path is within the branding directory
    const resolvedPath = path.resolve(logoPath)
    const resolvedBrandingDir = path.resolve(brandingDir)
    if (resolvedPath.startsWith(resolvedBrandingDir + path.sep)) {
      await fileStorage.deleteFile(logoPath)
    }
  } catch {
    // Ignore errors deleting the file
  }
}

/**
 * POST /api/admin/settings/logo
 * Upload a custom logo
 * Requires system admin
 *
 * The new file is written first and the settings updated after. If the update
 * fails the new file is removed again (the settings would never point to it);
 * the previous file is removed only once the settings point to the new one.
 */
export async function POST(request: Request) {
  try {
    const user = await requireSystemAdmin()
    const fileStorage = getFileStorage()

    const formData = await request.formData()
    const file = formData.get('logo') as File | null

    if (!file) {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 })
    }

    // Validate file type
    if (!ALLOWED_LOGO_TYPES.includes(file.type)) {
      return NextResponse.json(
        { error: `Invalid file type. Allowed: ${ALLOWED_LOGO_TYPES.join(', ')}` },
        { status: 400 },
      )
    }

    // Validate file size
    if (file.size > MAX_LOGO_SIZE) {
      return NextResponse.json(
        { error: `File too large. Maximum size is ${MAX_LOGO_SIZE / 1024 / 1024}MB` },
        { status: 400 },
      )
    }

    const isSvg = file.type === 'image/svg+xml'
    const bytes = await file.arrayBuffer()
    const rawBuffer = Buffer.from(bytes)

    // Magic byte validation: the declared type comes from the client, and sharp
    // decodes whatever the bytes are. Without this check an SVG labelled
    // image/png is rasterised by librsvg (CPU-heavy filters make that costly),
    // and other formats sharp knows (TIFF, HEIF, ...) get in. A logo declared
    // as image/svg+xml never reaches sharp: it is stored as-is below.
    if (!isSvg && !sniffRasterImageType(rawBuffer)) {
      logger.warn('Logo content is not an allowed image type', { declared: file.type })
      return NextResponse.json(
        {
          error: `File content is not a supported image. Allowed: ${ALLOWED_LOGO_TYPES.join(', ')}`,
        },
        { status: 400 },
      )
    }

    // Get current logo for cleanup
    const currentSettings = await db.systemSettings.findUnique({
      where: { id: 'system-settings' },
      select: { logoUrl: true },
    })

    // Save new logo
    const logoDir = fileStorage.join(process.cwd(), 'public', 'uploads', 'branding')
    await fileStorage.ensureDirectoryExists(logoDir)

    const filename = generateLogoFilename(isSvg)
    const filepath = fileStorage.join(logoDir, filename)

    let finalBuffer: Buffer
    if (isSvg) {
      // SVG: store as-is (admin-only upload, sanitization tracked in PUNT-400)
      finalBuffer = rawBuffer
    } else {
      // Raster images: resize, strip metadata, convert to WebP
      try {
        finalBuffer = await processLogoImage(rawBuffer)
        logger.debug('Logo processed successfully', {
          originalSize: rawBuffer.length,
          processedSize: finalBuffer.length,
          reduction: `${Math.round((1 - finalBuffer.length / rawBuffer.length) * 100)}%`,
        })
      } catch (error) {
        logger.error('Failed to process logo image', error instanceof Error ? error : undefined)
        return NextResponse.json(
          { error: 'Failed to process image. Please try a different file.' },
          { status: 400 },
        )
      }
    }

    await fileStorage.writeFile(filepath, finalBuffer)

    const logoUrl = `/uploads/branding/${filename}`

    // Update system settings with new logo URL
    try {
      await updateSystemSettingsRow({ logoUrl, updatedBy: user.id })
    } catch (error) {
      // The settings do not point to the file that was just written
      await fileStorage.deleteFile(filepath).catch(() => {})
      throw error
    }

    // Delete old logo file if exists, now that nothing points to it
    await removeLogoFile(fileStorage, currentSettings?.logoUrl)

    // Emit branding event for real-time sync
    const tabId = request.headers.get('x-tab-id') || undefined
    projectEvents.emitBrandingEvent({
      type: 'branding.updated',
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json({ success: true, logoUrl })
  } catch (error) {
    return handleApiError(error, 'upload logo')
  }
}

/**
 * DELETE /api/admin/settings/logo
 * Remove the custom logo
 * Requires system admin
 */
export async function DELETE(request: Request) {
  try {
    const user = await requireSystemAdmin()
    const fileStorage = getFileStorage()

    // Get current logo for cleanup
    const currentSettings = await db.systemSettings.findUnique({
      where: { id: 'system-settings' },
      select: { logoUrl: true },
    })

    // Clear logo URL in database
    await updateSystemSettingsRow({ logoUrl: null, updatedBy: user.id })

    // Delete logo file if exists
    await removeLogoFile(fileStorage, currentSettings?.logoUrl)

    // Emit branding event for real-time sync
    const tabId = request.headers.get('x-tab-id') || undefined
    projectEvents.emitBrandingEvent({
      type: 'branding.updated',
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json({ success: true })
  } catch (error) {
    return handleApiError(error, 'delete logo')
  }
}
