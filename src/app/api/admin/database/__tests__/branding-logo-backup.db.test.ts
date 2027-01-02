/**
 * The custom logo travels with a backup (real export and import handlers,
 * test database, a temporary uploads directory; the session and the password
 * confirmation are stand-ins).
 *
 * The branding settings name the logo file (`SystemSettings.logoUrl`). A
 * backup used to carry the setting and not the file, so a restore on another
 * server showed a broken image on every page, the login page included.
 *
 * The file is written like every file of a backup: only where the row that
 * names it says, and only if that is a place a logo can be.
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import JSZip from 'jszip'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { EXPORT_VERSION } from '@/lib/schemas/database-export'

const ADMIN = 'logo-admin'

const uploads = vi.hoisted(() => ({ root: '' }))

vi.mock('@/lib/serve-upload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/serve-upload')>()),
  getUploadRoot: () => uploads.root,
}))
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => ({ user: { id: ADMIN } })) }))
// The password confirmation is not what is tested here
vi.mock('@/lib/reauth', () => ({ requireReauth: vi.fn(async () => null) }))

import { POST as exportBackup } from '../export/route'
import { POST as importBackup } from '../import/route'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const LOGO = '/uploads/branding/logo-1700000006001.webp'
const LOGO_BYTES = Buffer.from('bytes of the logo')

/** The folder the temporary uploads directory is in: nothing may appear in it. */
let sandbox = ''

async function wipe() {
  await db.ticket.deleteMany()
  await db.column.deleteMany()
  await db.project.deleteMany()
  await db.user.deleteMany()
  await db.systemSettings.deleteMany()
}

/** Every file below the sandbox, relative to it. */
async function filesOnDisk(): Promise<string[]> {
  const entries = await readdir(sandbox, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(sandbox.length + 1))
    .sort()
}

async function emptyDisk() {
  await rm(sandbox, { recursive: true, force: true })
  sandbox = await mkdtemp(join(tmpdir(), 'punt-logo-backup-'))
  uploads.root = join(sandbox, 'public', 'uploads')
  await mkdir(uploads.root, { recursive: true })
}

async function putOnDisk(url: string, bytes: Buffer) {
  const path = join(uploads.root, url.replace(/^\/uploads\//, ''))
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, bytes)
}

const setLogo = (logoUrl: string | null, logoMode = 'custom') =>
  db.systemSettings.upsert({
    where: { id: 'system-settings' },
    create: { id: 'system-settings', appName: 'Logo Test', logoMode, logoUrl },
    update: { logoMode, logoUrl },
  })

const branding = () =>
  db.systemSettings.findUniqueOrThrow({
    where: { id: 'system-settings' },
    select: { appName: true, logoMode: true, logoUrl: true },
  })

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'punt-logo-backup-'))
})

beforeEach(async () => {
  await wipe()
  await emptyDisk()
  await db.user.create({
    data: { id: ADMIN, username: ADMIN, name: 'Admin', passwordHash: 'x', isSystemAdmin: true },
  })
  await setLogo(LOGO)
  await putOnDisk(LOGO, LOGO_BYTES)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterAll(async () => {
  await wipe()
  await rm(sandbox, { recursive: true, force: true })
})

const post = (path: string, body: unknown) =>
  new Request(`http://localhost/api/admin/database/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

async function exportBackupFile(options: Record<string, unknown> = { includeAvatars: true }) {
  const response = await exportBackup(
    post('export', { confirmPassword: 'not-checked-here', ...options }),
  )
  expect(response.status).toBe(200)
  return Buffer.from(await response.arrayBuffer())
}

async function importBackupFile(file: Buffer) {
  const response = await importBackup(
    post('import', {
      content: file.toString('base64'),
      confirmPassword: 'not-checked-here',
      confirmText: 'REPLACE ALL DATA',
    }),
  )
  return { status: response.status, body: await response.json() }
}

const filesInArchive = async (archive: Buffer) =>
  Object.keys((await JSZip.loadAsync(archive)).files)
    .filter((name) => name.startsWith('files/') && !name.endsWith('/'))
    .sort()

/**
 * The archive again with its settings naming `logoUrl`, and a file entry
 * under that name and under each of `entries` (what a crafted backup carries).
 */
async function withLogoUrl(archive: Buffer, logoUrl: string, entries: string[] = []) {
  const zip = await JSZip.loadAsync(archive)
  const backup = JSON.parse((await zip.file('backup.json')?.async('string')) as string)
  backup.data.systemSettings.logoUrl = logoUrl
  zip.file('backup.json', JSON.stringify(backup))
  for (const name of [`files${logoUrl}`, ...entries]) {
    zip.file(name, Buffer.from('planted'), { createFolders: false })
  }
  return zip.generateAsync({ type: 'nodebuffer' })
}

describe('exporting', () => {
  it('puts the logo file in the archive', async () => {
    const archive = await exportBackupFile()

    expect(await filesInArchive(archive)).toEqual([`files${LOGO}`])
    const entry = (await JSZip.loadAsync(archive)).file(`files${LOGO}`)
    expect(await entry?.async('nodebuffer')).toEqual(LOGO_BYTES)
  })

  it('reads the logo only from the branding folder, whatever the setting points at', async () => {
    await writeFile(join(sandbox, 'secret.webp'), 'not a logo')
    await putOnDisk('/uploads/avatars/face.webp', Buffer.from('a face'))
    for (const url of [
      '/uploads/branding/../../../secret.webp',
      '/uploads/avatars/face.webp',
      '/../secret.webp',
    ]) {
      await setLogo(url)

      expect([url, await filesInArchive(await exportBackupFile())]).toEqual([url, []])
    }
  })
})

describe('an export and import round trip', () => {
  it('brings the logo file back on a server that does not have it', async () => {
    const archive = await exportBackupFile()

    await emptyDisk()
    const { status, body } = await importBackupFile(archive)

    expect(status).toBe(200)
    expect(body.files).toMatchObject({ logoRestored: true, logoMissing: false, rejectedFiles: [] })
    expect(await readFile(join(uploads.root, 'branding', 'logo-1700000006001.webp'))).toEqual(
      LOGO_BYTES,
    )
    expect(await branding()).toEqual({ appName: 'Logo Test', logoMode: 'custom', logoUrl: LOGO })
  })

  it('brings back an SVG logo too', async () => {
    const svg = '/uploads/branding/logo-1700000006002.svg'
    await setLogo(svg)
    await putOnDisk(svg, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))
    const archive = await exportBackupFile()

    await emptyDisk()
    const { body } = await importBackupFile(archive)

    expect(body.files.logoRestored).toBe(true)
    expect(await filesOnDisk()).toEqual(['public/uploads/branding/logo-1700000006002.svg'])
  })

  it('has nothing to restore when the settings name no logo', async () => {
    await setLogo(null, 'letter')
    const archive = await exportBackupFile()

    await emptyDisk()
    const { body } = await importBackupFile(archive)

    expect(body.files).toMatchObject({ logoRestored: false, logoMissing: false })
    expect(await branding()).toMatchObject({ logoMode: 'letter', logoUrl: null })
    expect(await filesOnDisk()).toEqual([])
  })
})

describe('importing a backup that has no logo file', () => {
  /** A backup as it was written before the logo was included: the setting, no file. */
  async function backupWithoutLogoFile() {
    const zip = await JSZip.loadAsync(await exportBackupFile())
    zip.remove(`files${LOGO}`)
    return zip.generateAsync({ type: 'nodebuffer' })
  }

  it('keeps the setting when this server still has the file', async () => {
    const { status, body } = await importBackupFile(await backupWithoutLogoFile())

    expect(status).toBe(200)
    expect(body.files).toMatchObject({ logoRestored: false, logoMissing: false, missingFiles: [] })
    expect(await branding()).toMatchObject({ logoMode: 'custom', logoUrl: LOGO })
  })

  it('falls back to the default logo when the file is nowhere, and says so', async () => {
    const archive = await backupWithoutLogoFile()

    await emptyDisk()
    const { status, body } = await importBackupFile(archive)

    expect(status).toBe(200)
    expect(body.files).toMatchObject({ logoRestored: false, logoMissing: true })
    expect(body.files.missingFiles).toEqual([LOGO])
    // No setting is left pointing at a file that is not there
    expect(await branding()).toEqual({ appName: 'Logo Test', logoMode: 'default', logoUrl: null })
  })

  it('does the same for a JSON backup, which carries no files', async () => {
    const json = await exportBackupFile({})
    expect(JSON.parse(json.toString('utf8')).data.systemSettings.logoUrl).toBe(LOGO)

    // The file is still here: nothing changes
    expect((await importBackupFile(json)).body.files).toMatchObject({ logoMissing: false })
    expect(await branding()).toMatchObject({ logoMode: 'custom', logoUrl: LOGO })

    await emptyDisk()
    const { body } = await importBackupFile(json)

    expect(body.files).toMatchObject({ logoRestored: false, logoMissing: true })
    expect(await branding()).toMatchObject({ logoMode: 'default', logoUrl: null })
  })

  it('imports a backup written by an earlier version', async () => {
    // What version 1.4.0 wrote: no `uploads`, no deleted accounts, no file
    // for the logo its settings name
    const zip = new JSZip()
    zip.file(
      'backup.json',
      JSON.stringify({
        version: '1.4.0',
        exportedAt: '2026-11-01T10:00:00.000Z',
        exportedBy: 'old-admin',
        encrypted: false,
        options: { includeAttachments: true, includeAvatars: true },
        data: {
          systemSettings: {
            id: 'system-settings',
            updatedAt: '2026-10-01T10:00:00.000Z',
            updatedBy: null,
            appName: 'Old Install',
            logoMode: 'custom',
            logoUrl: '/uploads/branding/logo-1690000000000.webp',
            logoLetter: 'O',
            logoGradientFrom: '#f59e0b',
            logoGradientTo: '#ea580c',
            maxImageSizeMB: 10,
            maxVideoSizeMB: 100,
            maxDocumentSizeMB: 25,
            maxAttachmentsPerTicket: 20,
            allowedImageTypes: ['image/png'],
            allowedVideoTypes: ['video/mp4'],
            allowedDocumentTypes: ['application/pdf'],
            emailEnabled: false,
            emailProvider: 'none',
            emailFromAddress: '',
            emailFromName: 'Old',
            smtpHost: '',
            smtpPort: 587,
            smtpUsername: '',
            smtpSecure: true,
            emailPasswordReset: true,
            emailWelcome: false,
            emailVerification: false,
            emailInvitations: true,
            defaultRolePermissions: null,
          },
          users: [
            {
              id: 'old-admin',
              username: 'old-admin',
              email: null,
              name: 'Old Admin',
              avatar: null,
              avatarColor: null,
              createdAt: '2026-01-01T10:00:00.000Z',
              updatedAt: '2026-01-01T10:00:00.000Z',
              lastLoginAt: null,
              passwordHash: 'x',
              passwordChangedAt: null,
              emailVerified: null,
              isSystemAdmin: true,
              isActive: true,
              mcpApiKey: null,
            },
          ],
          projects: [],
          roles: [],
          columns: [],
          labels: [],
          sprints: [],
          projectMembers: [],
          projectSprintSettings: [],
          tickets: [],
          ticketLinks: [],
          ticketWatchers: [],
          comments: [],
          ticketEdits: [],
          attachments: [],
          ticketSprintHistory: [],
          invitations: [],
        },
      }),
    )

    const { status, body } = await importBackupFile(await zip.generateAsync({ type: 'nodebuffer' }))

    expect(body.error).toBeUndefined()
    expect(status).toBe(200)
    expect(body.counts.users).toBe(1)
    expect(body.files).toMatchObject({ logoRestored: false, logoMissing: true, rejectedFiles: [] })
    expect(await branding()).toEqual({ appName: 'Old Install', logoMode: 'default', logoUrl: null })
    expect(EXPORT_VERSION).toBe('1.4.0')
  })
})

describe('importing a backup whose logo names another place', () => {
  const BAD_LOGOS: Array<[string, string]> = [
    ['a parent directory', '/uploads/branding/../../../outside.webp'],
    ['an absolute path', '//etc/cron.d/logo-1.webp'],
    ['a file outside the uploads directory', '/logo-1700000006003.webp'],
    ['a subfolder', '/uploads/branding/sub/logo-1700000006003.webp'],
    ['an avatar', '/uploads/avatars/logo-1700000006003.webp'],
    ['an attachment', '/uploads/logo-1700000006003.webp'],
    ['another name', '/uploads/branding/index.html'],
    ['another type', '/uploads/branding/logo-1700000006003.html'],
    ['a name with a backslash', '/uploads/branding/..\\..\\logo-1.webp'],
    ['another site', 'https://files.example/logo-1700000006003.webp'],
  ]

  it.each(BAD_LOGOS)('writes nothing for %s', async (_name, url) => {
    const archive = await withLogoUrl(await exportBackupFile(), url)

    await emptyDisk()
    const { status, body } = await importBackupFile(archive)

    // The import succeeds; the entry is skipped and reported
    expect(status).toBe(200)
    expect(body.files.rejectedFiles).toEqual([url])
    expect(body.files.logoRestored).toBe(false)
    expect(await filesOnDisk()).toEqual([])
    expect(await branding()).toMatchObject({ logoMode: 'default', logoUrl: null })
  })

  it('never writes a file because the archive has an entry for it', async () => {
    // The settings name a proper logo; the archive also carries entries whose
    // names point out of the uploads directory
    const archive = await withLogoUrl(await exportBackupFile(), LOGO, [
      'files/uploads/branding/../../../escaped.webp',
      '../escaped.webp',
      '/tmp/escaped.webp',
      'files/uploads/branding/extra.html',
      'files/uploads/branding/logo-1700000009999.webp',
    ])

    await emptyDisk()
    const { status, body } = await importBackupFile(archive)

    expect(status).toBe(200)
    expect(body.files.logoRestored).toBe(true)
    expect(await filesOnDisk()).toEqual(['public/uploads/branding/logo-1700000006001.webp'])
  })
})
