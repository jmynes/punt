/**
 * The export size estimate counts every file an export carries (real
 * estimate handler and test database, a temporary uploads directory; the
 * session is a stand-in).
 *
 * An export with files carries the attachments, the images embedded in
 * descriptions and comments (an Upload row, no Attachment row) and the custom
 * logo. The estimate used to count the attachments only, so a project whose
 * tickets are full of screenshots looked a few kilobytes large.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { estimatedExportSize } from '@/lib/export-estimate'

const ADMIN = 'est-admin'

const uploads = vi.hoisted(() => ({ root: '' }))

vi.mock('@/lib/serve-upload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/serve-upload')>()),
  getUploadRoot: () => uploads.root,
}))
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => ({ user: { id: ADMIN } })) }))

import { type ExportSizeEstimate, GET as estimateExport } from '../route'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const ATTACHED = 'attached-1700000009001-aaaaaa.pdf'
const EMBEDDED = 'embedded-1700000009002-bbbbbb.png'
const EMBEDDED_TOO = 'embedded-1700000009003-cccccc.png'
const GONE = 'gone-1700000009004-dddddd.png'
const PRIVATE = 'private-1700000009005-eeeeee.png'
const OTHER = 'other-1700000009006-ffffff.png'
const LOGO = 'logo-1700000009007.webp'

async function wipe() {
  await db.upload.deleteMany()
  await db.attachment.deleteMany()
  await db.ticket.deleteMany()
  await db.column.deleteMany()
  await db.project.deleteMany()
  await db.user.deleteMany()
  await db.systemSettings.deleteMany()
}

beforeAll(async () => {
  uploads.root = await mkdtemp(join(tmpdir(), 'punt-estimate-'))
  await mkdir(join(uploads.root, 'branding'))
  const file = (name: string, size: number) =>
    writeFile(join(uploads.root, name), Buffer.alloc(size))
  await file(ATTACHED, 1000)
  await file(EMBEDDED, 20_000)
  await file(EMBEDDED_TOO, 3000)
  await file(PRIVATE, 400)
  await file(OTHER, 50_000)
  await file(join('branding', LOGO), 700)
})

beforeEach(async () => {
  await wipe()
  await db.user.create({
    data: { id: ADMIN, username: ADMIN, name: 'Admin', passwordHash: 'x', isSystemAdmin: true },
  })
  for (const id of ['est-project', 'est-other']) {
    await db.project.create({ data: { id, name: id, key: id.toUpperCase().replace('-', '') } })
    await db.column.create({ data: { id: `${id}-col`, name: 'To Do', order: 0, projectId: id } })
  }
  await db.ticket.create({
    data: {
      id: 'est-ticket',
      number: 1,
      title: 'With files',
      order: 0,
      projectId: 'est-project',
      columnId: 'est-project-col',
      description: `![a](/uploads/${EMBEDDED})`,
      attachments: {
        create: {
          filename: 'spec.pdf',
          mimeType: 'application/pdf',
          size: 1000,
          url: `/uploads/${ATTACHED}`,
        },
      },
    },
  })
  await db.upload.createMany({
    data: [
      // The attachment has a row too: it must not be counted twice
      { path: ATTACHED, uploaderId: ADMIN, projectId: 'est-project' },
      { path: EMBEDDED, uploaderId: ADMIN, projectId: 'est-project' },
      { path: EMBEDDED_TOO, uploaderId: ADMIN, projectId: 'est-project' },
      // A row whose file is no longer on disk adds nothing
      { path: GONE, uploaderId: ADMIN, projectId: 'est-project' },
      { path: PRIVATE, uploaderId: ADMIN, projectId: null },
      { path: OTHER, uploaderId: ADMIN, projectId: 'est-other' },
    ],
  })
  await db.systemSettings.create({
    data: { id: 'system-settings', logoMode: 'custom', logoUrl: `/uploads/branding/${LOGO}` },
  })
})

afterAll(async () => {
  await wipe()
  await rm(uploads.root, { recursive: true, force: true })
})

async function estimate(): Promise<ExportSizeEstimate> {
  const response = await estimateExport()
  expect(response.status).toBe(200)
  return response.json()
}

const project = (estimate: ExportSizeEstimate, id: string) => {
  const found = estimate.projects.find((candidate) => candidate.id === id)
  if (!found) throw new Error(`no project ${id} in the estimate`)
  return found
}

describe('the export size estimate', () => {
  it('counts the embedded images of each project, apart from its attachments', async () => {
    const result = await estimate()

    expect(project(result, 'est-project')).toMatchObject({
      attachmentCount: 1,
      attachmentSizeBytes: 1000,
      embeddedFileCount: 2,
      embeddedFileSizeBytes: 23_000,
    })
    expect(project(result, 'est-other')).toMatchObject({
      attachmentSizeBytes: 0,
      embeddedFileCount: 1,
      embeddedFileSizeBytes: 50_000,
    })
  })

  it('counts the files that belong to no project, and the logo', async () => {
    const result = await estimate()

    expect(result.global).toMatchObject({ unassignedFileSizeBytes: 400, logoSizeBytes: 700 })
    expect(result.totals).toMatchObject({
      attachmentBytes: 1000,
      embeddedFileBytes: 73_400,
      logoBytes: 700,
    })
    expect(result.totals.totalBytes).toBe(
      result.totals.baseDataBytes +
        result.totals.commentBytes +
        result.totals.activityBytes +
        result.totals.avatarBytes +
        1000 +
        73_400 +
        700,
    )
  })

  it('reads the size of the logo only from the branding folder', async () => {
    await db.systemSettings.update({
      where: { id: 'system-settings' },
      data: { logoUrl: `/uploads/${OTHER}` },
    })

    expect((await estimate()).global.logoSizeBytes).toBe(0)
  })

  it('is what the size shown for an export is added up from', async () => {
    const result = await estimate()
    const all = {
      includeComments: true,
      includeActivities: true,
      excludeProjectIds: new Set<string>(),
    }
    const data = estimatedExportSize(result, { ...all, includeAttachments: false })

    // Without files: the data, the profile pictures and the logo
    expect(data).toBe(
      result.totals.baseDataBytes +
        result.totals.commentBytes +
        result.totals.activityBytes +
        result.totals.avatarBytes +
        700,
    )
    // With files: the attachments and every embedded image on top
    expect(estimatedExportSize(result, { ...all, includeAttachments: true })).toBe(
      data + 1000 + 73_400,
    )
    // An excluded project takes its files with it; files of no project stay
    expect(
      estimatedExportSize(result, {
        ...all,
        includeAttachments: true,
        excludeProjectIds: new Set(['est-other']),
      }),
    ).toBe(data - project(result, 'est-other').baseEstimatedBytes + 1000 + 23_400)
  })
})
