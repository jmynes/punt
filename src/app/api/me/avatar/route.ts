import path from 'node:path'
import { NextResponse } from 'next/server'
import { isRecordNotFoundError, recordNotFoundResponse } from '@/lib/api-utils'
import { requireAuth } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { isDemoMode } from '@/lib/demo/demo-config'
import { projectEvents } from '@/lib/events'
import type { FileStorage } from '@/lib/file-storage'
import { processAvatarImage, sniffRasterImageType } from '@/lib/image-processing'
import { logger } from '@/lib/logger'
import { getFileStorage } from '@/lib/upload-storage'

const ALLOWED_AVATAR_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp']
const MAX_AVATAR_SIZE = 5 * 1024 * 1024 // 5MB

function generateAvatarFilename(userId: string): string {
  const timestamp = Date.now()
  // Always use .webp since we convert all avatars to WebP
  return `avatar-${userId}-${timestamp}.webp`
}

/**
 * Remove the file of a stored avatar URL. Only a file inside the avatars
 * directory is removed, and a failure is ignored: the file is no longer
 * referenced either way.
 */
async function removeAvatarFile(fileStorage: FileStorage, avatarUrl: string | null | undefined) {
  if (!avatarUrl?.startsWith('/uploads/avatars/')) return
  try {
    const avatarDir = fileStorage.join(process.cwd(), 'public', 'uploads', 'avatars')
    const avatarPath = fileStorage.join(process.cwd(), 'public', avatarUrl)

    // Security: Verify resolved path is within the avatars directory
    const resolvedPath = path.resolve(avatarPath)
    const resolvedAvatarDir = path.resolve(avatarDir)
    if (resolvedPath.startsWith(resolvedAvatarDir + path.sep)) {
      await fileStorage.deleteFile(avatarPath)
    }
  } catch {
    // Ignore errors deleting the file
  }
}

/**
 * POST /api/me/avatar - Upload avatar
 *
 * The new file is written first and the user row updated after. If the update
 * fails the new file is removed again (no row would ever point to it); the
 * previous file is removed only once the row points to the new one.
 */
export async function POST(request: Request) {
  try {
    // Handle demo mode - return success without persisting
    if (isDemoMode()) {
      return NextResponse.json({
        success: true,
        avatar: null,
        message: 'Avatar upload simulated in demo mode (changes are not persisted)',
      })
    }

    const currentUser = await requireAuth()
    const fileStorage = getFileStorage()

    const formData = await request.formData()
    const file = formData.get('avatar') as File | null

    if (!file) {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 })
    }

    // Validate file type
    if (!ALLOWED_AVATAR_TYPES.includes(file.type)) {
      return NextResponse.json(
        { error: `Invalid file type. Allowed: ${ALLOWED_AVATAR_TYPES.join(', ')}` },
        { status: 400 },
      )
    }

    // Validate file size
    if (file.size > MAX_AVATAR_SIZE) {
      return NextResponse.json(
        { error: `File too large. Maximum size is ${MAX_AVATAR_SIZE / 1024 / 1024}MB` },
        { status: 400 },
      )
    }

    const bytes = await file.arrayBuffer()
    const rawBuffer = Buffer.from(bytes)

    // Magic byte validation: the declared type comes from the client, and sharp
    // decodes whatever the bytes are. Without this check an SVG labelled
    // image/png is rasterised by librsvg (CPU-heavy filters make that a cheap
    // denial of service), and other formats sharp knows (TIFF, HEIF, ...) get in.
    if (!sniffRasterImageType(rawBuffer)) {
      logger.warn('Avatar content is not an allowed image type', { declared: file.type })
      return NextResponse.json(
        {
          error: `File content is not a supported image. Allowed: ${ALLOWED_AVATAR_TYPES.join(', ')}`,
        },
        { status: 400 },
      )
    }

    // Get old avatar path for cleanup
    const existingUser = await db.user.findUnique({
      where: { id: currentUser.id },
      select: { avatar: true },
    })

    // Save new avatar
    const avatarDir = fileStorage.join(process.cwd(), 'public', 'uploads', 'avatars')
    await fileStorage.ensureDirectoryExists(avatarDir)

    const filename = generateAvatarFilename(currentUser.id)
    const filepath = fileStorage.join(avatarDir, filename)

    // Process image: resize, strip metadata, convert to WebP
    let processedBuffer: Buffer
    try {
      processedBuffer = await processAvatarImage(rawBuffer)
      logger.debug('Avatar processed successfully', {
        originalSize: rawBuffer.length,
        processedSize: processedBuffer.length,
        reduction: `${Math.round((1 - processedBuffer.length / rawBuffer.length) * 100)}%`,
      })
    } catch (error) {
      logger.error('Failed to process avatar image', error instanceof Error ? error : undefined)
      return NextResponse.json(
        { error: 'Failed to process image. Please try a different file.' },
        { status: 400 },
      )
    }

    await fileStorage.writeFile(filepath, processedBuffer)

    const avatarUrl = `/uploads/avatars/${filename}`

    // Update user avatar in database
    let user: { id: string; avatar: string | null }
    try {
      user = await db.user.update({
        where: { id: currentUser.id },
        data: { avatar: avatarUrl },
        select: {
          id: true,
          avatar: true,
        },
      })
    } catch (error) {
      // No row points to the file that was just written
      await fileStorage.deleteFile(filepath).catch(() => {})
      throw error
    }

    // Delete old avatar file if exists, now that nothing points to it
    await removeAvatarFile(fileStorage, existingUser?.avatar)

    // Emit SSE event for avatar update
    const tabId = request.headers.get('x-tab-id') || undefined
    projectEvents.emitUserEvent({
      type: 'user.updated',
      userId: currentUser.id,
      tabId,
      timestamp: Date.now(),
      changes: {
        avatar: user.avatar,
      },
    })

    return NextResponse.json({ success: true, avatar: user.avatar })
  } catch (error) {
    // The row was deleted by another request after it was looked up
    if (isRecordNotFoundError(error)) return recordNotFoundResponse()
    if (error instanceof Error) {
      if (error.message === 'Unauthorized') {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
      }
      if (error.message === 'Account disabled') {
        return NextResponse.json({ error: 'Account disabled' }, { status: 403 })
      }
    }
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

// DELETE /api/me/avatar - Remove avatar
export async function DELETE(request: Request) {
  try {
    // Handle demo mode - return success without persisting
    if (isDemoMode()) {
      return NextResponse.json({ success: true })
    }

    const currentUser = await requireAuth()
    const fileStorage = getFileStorage()

    // Get current avatar for cleanup
    const existingUser = await db.user.findUnique({
      where: { id: currentUser.id },
      select: { avatar: true },
    })

    // Clear avatar in database
    await db.user.update({
      where: { id: currentUser.id },
      data: { avatar: null },
    })

    // Delete avatar file if exists
    await removeAvatarFile(fileStorage, existingUser?.avatar)

    // Emit SSE event for avatar removal
    const tabId = request.headers.get('x-tab-id') || undefined
    projectEvents.emitUserEvent({
      type: 'user.updated',
      userId: currentUser.id,
      tabId,
      timestamp: Date.now(),
      changes: {
        avatar: null,
      },
    })

    return NextResponse.json({ success: true })
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === 'Unauthorized') {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
      }
      if (error.message === 'Account disabled') {
        return NextResponse.json({ error: 'Account disabled' }, { status: 403 })
      }
    }
    // The row was deleted by another request after it was looked up
    if (isRecordNotFoundError(error)) return recordNotFoundResponse()
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
