import path from 'node:path'
import { logger } from '@/lib/logger'
import { getFileStorage } from '@/lib/upload-storage'

/**
 * Remove the file of a stored avatar URL ("/uploads/avatars/<file>"). Only a
 * file inside the avatars directory is ever removed, whatever the URL says.
 *
 * Never throws: the row that pointed at the file is already gone or changed,
 * and a file that cannot be removed must not fail the request that did that.
 */
export async function removeAvatarFile(avatarUrl: string | null | undefined): Promise<void> {
  if (!avatarUrl?.startsWith('/uploads/avatars/')) return
  const fileStorage = getFileStorage()
  try {
    const avatarDir = path.resolve(fileStorage.join(process.cwd(), 'public', 'uploads', 'avatars'))
    const avatarPath = path.resolve(fileStorage.join(process.cwd(), 'public', avatarUrl))
    if (!avatarPath.startsWith(avatarDir + path.sep)) return
    await fileStorage.deleteFile(avatarPath)
  } catch (error) {
    // Already gone, or not removable: nothing refers to it any more either way
    logger.warn('Could not remove an avatar file', error)
  }
}
