/**
 * The name an attachment is shown under (`attachmentDisplayName`).
 *
 * The request may say what the file was called; that is text to show and
 * nothing more. Whatever it says, the result is a plain name: no path, no
 * control or text-direction characters, a bounded length, and an extension
 * that matches the type the stored file is served as.
 */

import { describe, expect, it } from 'vitest'
import {
  attachmentDisplayName,
  MAX_ATTACHMENT_NAME_LENGTH,
  type StoredUpload,
} from '@/lib/stored-uploads'

const stored = (filename: string, mediaType: string | null): StoredUpload => ({
  filename,
  url: `/uploads/${filename}`,
  size: 10,
  mediaType,
})

const PNG = stored('diagram-1700000000000-abc123.png', 'image/png')
const JPG = stored('photo-1700000000000-abc123.jpg', 'image/jpeg')
const TXT = stored('notes-1700000000000-abc123.txt', 'text/plain')
/** A type an administrator allowed on top: stored without a type of its own */
const BIN = stored('archive-1700000000000-abc123.bin', null)

describe('attachmentDisplayName', () => {
  it('keeps the name the user gave the file', () => {
    expect(attachmentDisplayName(PNG, 'Architecture diagram (final).png')).toBe(
      'Architecture diagram (final).png',
    )
    expect(attachmentDisplayName(JPG, 'Urlaub 2026 – Zürich.JPG')).toBe('Urlaub 2026 – Zürich.JPG')
    expect(attachmentDisplayName(JPG, 'photo.jpeg')).toBe('photo.jpeg')
    expect(attachmentDisplayName(BIN, 'backup.zip')).toBe('backup.zip')
    expect(attachmentDisplayName(PNG, '家族 👨‍👩‍👧.png')).toBe('家族 👨‍👩‍👧.png')
  })

  it('falls back to the stored name when the request gives none it can show', () => {
    for (const requested of [undefined, null, 42, {}, '', '   ', '...', '/', '\u0000\u202E']) {
      expect(attachmentDisplayName(PNG, requested)).toBe(PNG.filename)
    }
  })

  it.each([
    ['../../../etc/passwd', 'passwd.png'],
    ['/etc/passwd', 'passwd.png'],
    ['..\\..\\secret.png', 'secret.png'],
    ['C:\\fakepath\\holiday.png', 'holiday.png'],
    ['uploads/avatars/someone.png', 'someone.png'],
    ['.htaccess', 'htaccess.png'],
    ['..', PNG.filename],
  ])('keeps no path: %s is shown as %s', (requested, shown) => {
    const name = attachmentDisplayName(PNG, requested)

    expect(name).toBe(shown)
    expect(name).not.toMatch(/[\\/]/)
  })

  it('drops control characters, line breaks and text-direction marks', () => {
    expect(attachmentDisplayName(PNG, 'dia\u0000gram\r\n.png')).toBe('diagram.png')
    expect(attachmentDisplayName(PNG, 'a\tb\u2028c  d.png')).toBe('abc d.png')
    // "invoice\u202Egnp.exe" would read as "invoiceexe.png"
    expect(attachmentDisplayName(PNG, 'invoice\u202Egnp.exe')).toBe('invoicegnp.exe.png')
    expect(attachmentDisplayName(PNG, '\uFEFFname\u200B.png')).toBe('name.png')
  })

  it('does not let the name claim a type the file is not served as', () => {
    // A picture sent as a document, a program or a page
    expect(attachmentDisplayName(PNG, 'invoice.pdf')).toBe('invoice.pdf.png')
    expect(attachmentDisplayName(PNG, 'setup.exe')).toBe('setup.exe.png')
    expect(attachmentDisplayName(TXT, 'page.html')).toBe('page.html.txt')
    expect(attachmentDisplayName(PNG, 'no extension')).toBe('no extension.png')
    expect(attachmentDisplayName(PNG, 'diagram.png.')).toBe('diagram.png')
    // A file the server only stores cannot pass for one it names
    expect(attachmentDisplayName(BIN, 'photo.png')).toBe('photo.png.bin')
  })

  it('limits the length and keeps the extension', () => {
    const long = attachmentDisplayName(PNG, `${'a'.repeat(5000)}.png`)
    expect([...long]).toHaveLength(MAX_ATTACHMENT_NAME_LENGTH)
    expect(long.endsWith('.png')).toBe(true)

    const forged = attachmentDisplayName(PNG, `${'b'.repeat(5000)}.pdf`)
    expect([...forged]).toHaveLength(MAX_ATTACHMENT_NAME_LENGTH)
    expect(forged.endsWith('.png')).toBe(true)

    // Counted in characters, and none cut in half
    const emoji = attachmentDisplayName(PNG, `${'😀'.repeat(400)}.png`)
    expect([...emoji]).toHaveLength(MAX_ATTACHMENT_NAME_LENGTH)
    expect(emoji).toBe(`${'😀'.repeat(MAX_ATTACHMENT_NAME_LENGTH - 4)}.png`)
  })
})
