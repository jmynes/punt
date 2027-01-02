import { NextResponse } from 'next/server'
import { handleApiError } from '@/lib/api-utils'
import { requireAuth, requireMembership, requireProjectByKey } from '@/lib/auth-helpers'
import { logger } from '@/lib/logger'
import {
  getFileCategoryForMimeType,
  getMaxSizeForMimeType,
  getSystemSettings,
  getUploadConfig,
} from '@/lib/system-settings'
import { recordUploads } from '@/lib/upload-access'
import { checkUploadContent } from '@/lib/upload-content'
import { getFileStorage } from '@/lib/upload-storage'
import { sweepUploadsIfDue } from '@/lib/upload-sweep'

// Allowed extensions mapped from MIME types - prevents dual extension attacks
const SAFE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/ogg': 'ogg',
  'video/quicktime': 'mov',
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/plain': 'txt',
  'text/csv': 'csv',
}

function generateFilename(originalName: string, mimeType: string): string {
  const timestamp = Date.now()
  const random = Math.random().toString(36).substring(2, 8)
  // Use safe extension based on MIME type to prevent dual extension attacks (e.g., shell.php.jpg)
  const extension = SAFE_EXTENSIONS[mimeType] || 'bin'
  // Strip ALL extensions from original name and sanitize
  const baseName = originalName
    .replace(/\.[^/.]+/g, '') // Remove all extensions
    .replace(/[^a-zA-Z0-9-_]/g, '_') // Sanitize
    .substring(0, 50) // Limit length
  return `${baseName}-${timestamp}-${random}.${extension}`
}

interface UploadedFileInfo {
  id: string
  filename: string
  originalName: string
  mimetype: string
  size: number
  url: string
  category: 'image' | 'video' | 'document'
}

/**
 * POST /api/upload - store one or more attachment files
 *
 * Form fields: `files` (one or more), and `projectId` (key or id) naming the
 * project the files are for. The uploader must be a member of it. Each stored
 * file gets an Upload row with the uploader and that project, and the row
 * decides who can read the file (src/lib/upload-access.ts): the project's
 * members. Without `projectId` the files belong to no project and only the
 * uploader can read them.
 *
 * All or nothing: every file is validated (type, content, size) before any is
 * written, and if a write or the recording fails the files already written
 * are removed. A request must not leave files behind that no response ever
 * named.
 */
export async function POST(request: Request) {
  try {
    const user = await requireAuth()

    logger.info('File upload request received')
    const formData = await request.formData()
    const files = formData.getAll('files') as File[]

    // The project the files belong to. Checked before anything is read or
    // stored: 404 for no such project, 403 for a project the uploader is not in
    const [projectField] = formData.getAll('projectId')
    let projectId: string | null = null
    if (typeof projectField === 'string' && projectField.trim() !== '') {
      projectId = await requireProjectByKey(projectField.trim())
      await requireMembership(user.id, projectId)
    }

    if (!files || files.length === 0) {
      logger.warn('Upload request with no files')
      return NextResponse.json({ error: 'No files provided' }, { status: 400 })
    }

    logger.debug('Processing file upload', { fileCount: files.length })

    // Get dynamic settings from database
    const settings = await getSystemSettings()
    const allowedTypes = [
      ...settings.allowedImageTypes,
      ...settings.allowedVideoTypes,
      ...settings.allowedDocumentTypes,
    ]

    // Pass 1: validate every file. Nothing is written until all have passed.
    const accepted: Array<{ file: File; buffer: Buffer; mimeType: string }> = []
    for (const file of files) {
      logger.debug('Validating file', { name: file.name, type: file.type, size: file.size })

      // Validate file type
      if (!allowedTypes.includes(file.type)) {
        logger.warn('File type not allowed', { name: file.name, type: file.type })
        return NextResponse.json({ error: `File type not allowed: ${file.type}` }, { status: 400 })
      }

      // Read file contents
      const bytes = await file.arrayBuffer()
      const buffer = Buffer.from(bytes)

      // Magic byte validation - the content must match the declared type.
      // A real file with the wrong label is kept as the type it really is,
      // which decides the stored extension and the Content-Type it is served with
      const contentCheck = await checkUploadContent(buffer, file.type, allowedTypes)
      if (!contentCheck.ok) {
        logger.warn('File content does not match declared type', {
          name: file.name,
          declared: file.type,
          detected: contentCheck.detected,
        })
        return NextResponse.json(
          { error: 'File content does not match declared type' },
          { status: 400 },
        )
      }
      const mimeType = contentCheck.type

      // Validate file size
      const maxSize = getMaxSizeForMimeType(mimeType, settings)
      if (file.size > maxSize) {
        logger.warn('File too large', { name: file.name, size: file.size, maxSize })
        return NextResponse.json(
          {
            error: `File too large: ${file.name}. Maximum size is ${Math.round(maxSize / 1024 / 1024)}MB`,
          },
          { status: 400 },
        )
      }

      accepted.push({ file, buffer, mimeType })
    }

    // Pass 2: write. Ensure upload directory exists
    const storage = getFileStorage()
    const uploadDir = storage.join(process.cwd(), 'public', 'uploads')
    await storage.ensureDirectoryExists(uploadDir)

    const uploadedFiles: UploadedFileInfo[] = []
    const writtenPaths: string[] = []
    try {
      for (const { file, buffer, mimeType } of accepted) {
        // Generate unique filename based on MIME type (prevents dual extension attacks)
        const filename = generateFilename(file.name, mimeType)
        const filepath = storage.join(uploadDir, filename)

        // Recorded before the write: a write that fails can leave a partial file
        writtenPaths.push(filepath)
        await storage.writeFile(filepath, buffer)

        uploadedFiles.push({
          id: `upload-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`,
          filename,
          originalName: file.name,
          mimetype: mimeType,
          size: file.size,
          url: `/uploads/${filename}`,
          category: getFileCategoryForMimeType(mimeType, settings),
        })
        logger.info('File uploaded successfully', {
          filename,
          originalName: file.name,
          size: file.size,
        })
      }

      // Who stored the files and for which project: without this row nobody
      // but a system admin could read them
      await recordUploads(
        uploadedFiles.map((file) => file.filename),
        user.id,
        projectId,
      )
    } catch (error) {
      // The request fails as a whole: remove what it wrote so far
      await Promise.allSettled(writtenPaths.map((filepath) => storage.deleteFile(filepath)))
      throw error
    }

    sweepUploadsIfDue()

    logger.info('All files uploaded successfully', { count: uploadedFiles.length })
    return NextResponse.json({
      success: true,
      files: uploadedFiles,
    })
  } catch (error) {
    // 401/403 for a failed auth check (it used to be a 500), 500 for the rest
    return handleApiError(error, 'upload file')
  }
}

// Return allowed types for client-side validation
export async function GET() {
  // Only signed-in users (and API keys) read the upload settings: a failed
  // auth check answers 401/403, not the defaults below
  try {
    await requireAuth()
  } catch (error) {
    return handleApiError(error, 'fetch upload config')
  }

  try {
    const config = await getUploadConfig()
    return NextResponse.json(config)
  } catch (error) {
    logger.error(
      'Failed to fetch upload config',
      error instanceof Error ? error : new Error(String(error)),
    )
    // Return sensible defaults if settings fetch fails
    return NextResponse.json({
      allowedTypes: [
        'image/jpeg',
        'image/png',
        'image/gif',
        'image/webp',
        'video/mp4',
        'video/webm',
        'video/ogg',
        'video/quicktime',
        'application/pdf',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'text/plain',
        'text/csv',
      ],
      maxSizes: {
        image: 10 * 1024 * 1024,
        video: 100 * 1024 * 1024,
        document: 25 * 1024 * 1024,
      },
      maxAttachmentsPerTicket: 20,
    })
  }
}
