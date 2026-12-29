/**
 * URLs of images in descriptions and comments.
 *
 * An image uploaded through the editor is stored in the text by its
 * app-relative URL, `/uploads/<name>`, without the base path: the text stays
 * valid when the app moves to another address or subpath. Two things follow:
 *
 * - whatever shows such an image adds the base path when it renders it
 *   (`displayImageUrl`), and
 * - the image dialog accepts that relative URL next to ordinary web
 *   addresses (`parseImageUrl`).
 *
 * Pure string functions, safe on the client and the server.
 */

import { assetUrl, basePath } from '@/lib/base-path'
import { UPLOAD_URL_PREFIX, uploadPathFromUrl } from '@/lib/upload-paths'

/**
 * The stored form (`/uploads/<name>`) of a URL that names one of the app's
 * own uploads, written with or without the base path in front. Null for any
 * other URL.
 */
export function ownUploadUrl(url: string): string | null {
  const relative =
    basePath && url.startsWith(`${basePath}${UPLOAD_URL_PREFIX}`) ? url.slice(basePath.length) : url
  return uploadPathFromUrl(relative) === null ? null : relative
}

/**
 * The URL to request an image from, given the URL stored in the text: an
 * app-relative `/uploads/...` path gets the base path in front. Anything else
 * (another site, a path that already carries the base path) is left as it is.
 */
export function displayImageUrl(src: string): string {
  return src.startsWith(UPLOAD_URL_PREFIX) ? (assetUrl(src) ?? src) : src
}

/** Raster images only: an SVG can carry markup, and nothing else is an image. */
const DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/i

export type ParsedImageUrl = { ok: true; src: string } | { ok: false; error: string }

export const IMAGE_URL_ERROR =
  'Enter a web address that starts with http:// or https://, or upload an image'

/**
 * Check what was typed into the image dialog and return the URL to store.
 *
 * Accepted: an absolute http(s) URL, the URL of an upload of this app
 * (`/uploads/<name>`, stored without the base path even when typed with it),
 * and an inline `data:` raster image. Nothing else: no `javascript:`, no
 * other scheme, no other relative path.
 */
export function parseImageUrl(input: string): ParsedImageUrl {
  const value = input.trim()
  if (!value) return { ok: false, error: 'Please provide an image URL or upload a file' }

  const upload = ownUploadUrl(value)
  if (upload) return { ok: true, src: upload }

  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value)
      if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname) {
        return { ok: true, src: value }
      }
    } catch {
      // Not a URL: refused below
    }
    return { ok: false, error: IMAGE_URL_ERROR }
  }

  if (DATA_IMAGE.test(value)) return { ok: true, src: value }

  return { ok: false, error: IMAGE_URL_ERROR }
}
