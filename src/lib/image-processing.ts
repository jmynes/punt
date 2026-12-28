import sharp from 'sharp'

const AVATAR_MAX_SIZE = 256 // Max dimension in pixels
const AVATAR_QUALITY = 85 // WebP quality (0-100)

const LOGO_MAX_SIZE = 128 // Max dimension in pixels
const LOGO_QUALITY = 90 // WebP quality (0-100)

export type RasterImageType = 'jpeg' | 'png' | 'gif' | 'webp'

/**
 * Identify a raster image by its magic bytes, ignoring the type the client declared.
 *
 * sharp decodes whatever the bytes are, including SVG (rasterised by librsvg)
 * and formats such as TIFF or HEIF. Callers that only accept JPEG/PNG/GIF/WebP
 * must check the content with this before handing it to sharp. A buffer that
 * starts with one of these signatures is decoded by that format's own loader.
 *
 * @returns The detected type, or null when the content is none of the four
 */
export function sniffRasterImageType(buffer: Buffer): RasterImageType | null {
  const startsWith = (signature: number[], offset = 0) =>
    buffer.length >= offset + signature.length &&
    signature.every((byte, index) => buffer[offset + index] === byte)

  // JPEG: FF D8 FF
  if (startsWith([0xff, 0xd8, 0xff])) return 'jpeg'
  // PNG: 89 "PNG" CR LF 1A LF
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png'
  // GIF: "GIF87a" or "GIF89a"
  if (
    startsWith([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    startsWith([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  ) {
    return 'gif'
  }
  // WebP: "RIFF" <4-byte size> "WEBP"
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) {
    return 'webp'
  }
  return null
}

/**
 * Refuse content that is not JPEG, PNG, GIF or WebP before it reaches sharp.
 * The upload routes check this themselves to answer with a clear error; this
 * is the same check at the point of use, so no caller can skip it.
 */
function assertRasterImage(inputBuffer: Buffer): void {
  if (!sniffRasterImageType(inputBuffer)) {
    throw new Error('Image content is not a supported raster image (JPEG, PNG, GIF or WebP)')
  }
}

/**
 * Process an avatar image using sharp:
 * - Strips all metadata (EXIF, IPTC, XMP, ICC profiles, etc.)
 * - Removes any steganographically embedded data by re-encoding
 * - Resizes to max 256x256 (preserving aspect ratio)
 * - Converts to WebP for optimal compression
 *
 * @param inputBuffer - The raw image buffer (must be JPEG, PNG, GIF or WebP)
 * @returns Processed image buffer as WebP
 * @throws If the content is not one of those four formats
 */
export async function processAvatarImage(inputBuffer: Buffer): Promise<Buffer> {
  assertRasterImage(inputBuffer)
  return (
    sharp(inputBuffer)
      // Auto-rotate based on EXIF orientation before processing
      .rotate()
      // Resize to max dimensions, preserving aspect ratio
      // 'inside' fit means the image will fit within the box, never exceeding it
      .resize(AVATAR_MAX_SIZE, AVATAR_MAX_SIZE, {
        fit: 'inside',
        withoutEnlargement: true, // Don't upscale small images
      })
      // Convert to WebP with lossy compression
      // Re-encoding destroys any steganographic data
      // Not calling .withMetadata() strips all EXIF, ICC, XMP metadata by default
      .webp({
        quality: AVATAR_QUALITY,
        effort: 4, // Balance between speed and compression (0-6)
      })
      .toBuffer()
  )
}

/**
 * Process a logo image using sharp:
 * - Strips all metadata (EXIF, IPTC, XMP, ICC profiles, etc.)
 * - Removes any steganographically embedded data by re-encoding
 * - Resizes to max 128x128 (preserving aspect ratio)
 * - Converts to WebP for optimal compression
 *
 * @param inputBuffer - The raw image buffer (must be JPEG, PNG, GIF or WebP)
 * @returns Processed image buffer as WebP
 * @throws If the content is not one of those four formats
 */
export async function processLogoImage(inputBuffer: Buffer): Promise<Buffer> {
  assertRasterImage(inputBuffer)
  return (
    sharp(inputBuffer)
      // Auto-rotate based on EXIF orientation before processing
      .rotate()
      // Resize to max dimensions, preserving aspect ratio
      .resize(LOGO_MAX_SIZE, LOGO_MAX_SIZE, {
        fit: 'inside',
        withoutEnlargement: true,
      })
      // Convert to WebP with high quality for logo
      .webp({
        quality: LOGO_QUALITY,
        effort: 4,
      })
      .toBuffer()
  )
}
