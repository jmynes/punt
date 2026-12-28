import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { sniffRasterImageType } from '../image-processing'

function rasterImage() {
  return sharp({
    create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 120, b: 200 } },
  })
}

describe('sniffRasterImageType', () => {
  it.each([
    ['jpeg', () => rasterImage().jpeg().toBuffer()],
    ['png', () => rasterImage().png().toBuffer()],
    ['gif', () => rasterImage().gif().toBuffer()],
    ['webp', () => rasterImage().webp().toBuffer()],
  ] as const)('recognises a real %s', async (type, build) => {
    expect(sniffRasterImageType(await build())).toBe(type)
  })

  it('recognises a GIF87a signature', () => {
    expect(sniffRasterImageType(Buffer.from('GIF87a....'))).toBe('gif')
  })

  it.each([
    ['SVG', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
    ['SVG with an XML prolog', '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'],
    ['SVG after leading whitespace', '\n  <svg xmlns="http://www.w3.org/2000/svg"/>'],
    ['plain text', 'hello'],
    ['an empty buffer', ''],
    ['a RIFF container that is not WebP', 'RIFF\0\0\0\0WAVEfmt '],
    ['a truncated PNG signature', '\x89PNG'],
  ])('returns null for %s', (_name, content) => {
    expect(sniffRasterImageType(Buffer.from(content, 'latin1'))).toBeNull()
  })

  it('returns null for formats sharp can decode but uploads do not allow', async () => {
    expect(sniffRasterImageType(await rasterImage().tiff().toBuffer())).toBeNull()
    expect(sniffRasterImageType(await rasterImage().avif().toBuffer())).toBeNull()
  })
})
