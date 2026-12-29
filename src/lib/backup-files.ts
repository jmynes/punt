/**
 * Where the files of a backup live below the uploads directory.
 *
 * A backup names its files by URL: an attachment or an embedded image as
 * `/uploads/<name>`, an avatar as `/uploads/avatars/<name>`. Those URLs come
 * from the database on export (where a row from an earlier import can hold
 * anything) and from the backup on import, so neither is trusted: the export
 * reads and the import writes only where this function says.
 *
 * IMPORTANT: server-side only.
 */

import { isStoredUploadName, storedUploadName } from '@/lib/stored-uploads'

/** What a file of a backup is: a stored upload (attached or embedded), or a profile picture. */
export type BackupFileKind = 'upload' | 'avatar'

/** Where avatars are served from; they are in the `avatars` folder of the uploads directory. */
const AVATAR_URL_PREFIX = '/uploads/avatars/'

/**
 * The location of a backup's file below the uploads directory, as path
 * segments, or null when the URL is not one such a file can have.
 *
 * `<name>` must be a name the upload routes can have given a file
 * (`isStoredUploadName`: no folder, no parent directory, no hidden file, at
 * most 255 characters). An upload is directly in the uploads directory and an
 * avatar directly in its `avatars` folder; an upload that names an avatar, or
 * the other way round, is refused like any other path.
 */
export function backupFileSegments(url: string, kind: BackupFileKind): string[] | null {
  if (kind === 'upload') {
    const name = storedUploadName(url)
    return name ? [name] : null
  }
  if (!url.startsWith(AVATAR_URL_PREFIX)) return null
  const name = url.slice(AVATAR_URL_PREFIX.length)
  return isStoredUploadName(name) ? ['avatars', name] : null
}
