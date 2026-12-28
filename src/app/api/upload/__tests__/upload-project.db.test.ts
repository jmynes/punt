/**
 * POST /api/upload records who stored each file and for which project, and
 * that record decides who can read the file afterwards (real handlers, real
 * test database and a sandbox uploads directory; only the session is mocked).
 *
 * The request names the project (`projectId` form field, key or id). The
 * server checks that the uploader is a member before it stores anything.
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const caller = vi.hoisted(() => ({ sessionUserId: null as string | null }))

vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => (caller.sessionUserId ? { user: { id: caller.sessionUserId } } : null)),
}))

// Detection is real. Under jsdom the global Uint8Array is not the one Buffer
// extends and file-type accepts nothing else, so it gets a copy it recognises.
vi.mock('file-type', async (importOriginal) => {
  const actual = await importOriginal<typeof import('file-type')>()
  return {
    ...actual,
    fileTypeFromBuffer: (input: Uint8Array) => actual.fileTypeFromBuffer(new Uint8Array(input)),
  }
})

import { GET as serve } from '@/app/api/uploads/[...path]/route'
import { POST } from '../route'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const MEMBER = 'upproj-member'
const TEAMMATE = 'upproj-teammate'
const OUTSIDER = 'upproj-outsider'
const ADMIN = 'upproj-admin'
const USERS = [MEMBER, TEAMMATE, OUTSIDER, ADMIN]
const PROJECT = { id: 'upproj-project', key: 'UPPROJ' }

// A real 1x1 PNG: the upload route checks the content against the declared type
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

let projectDir: string

async function cleanup() {
  await db.upload.deleteMany({ where: { uploaderId: { in: USERS } } })
  await db.project.deleteMany({ where: { id: PROJECT.id } })
  await db.user.deleteMany({ where: { id: { in: USERS } } })
}

beforeAll(async () => {
  await cleanup()
  await db.user.createMany({
    data: USERS.map((id) => ({
      id,
      username: id,
      name: id,
      passwordHash: 'x',
      isSystemAdmin: id === ADMIN,
    })),
  })
  await db.project.create({ data: { id: PROJECT.id, name: 'Uploads', key: PROJECT.key } })
  const role = await db.role.create({
    data: { name: 'Member', projectId: PROJECT.id, position: 1, permissions: [] },
  })
  await db.projectMember.createMany({
    data: [MEMBER, TEAMMATE].map((userId) => ({ userId, projectId: PROJECT.id, roleId: role.id })),
  })
})

afterAll(cleanup)

beforeEach(async () => {
  projectDir = await mkdtemp(join(tmpdir(), 'punt-upload-project-'))
  await mkdir(join(projectDir, 'public'), { recursive: true })
  vi.spyOn(process, 'cwd').mockReturnValue(projectDir)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await db.upload.deleteMany({ where: { uploaderId: { in: USERS } } })
  await rm(projectDir, { recursive: true, force: true })
})

/**
 * Send an upload. jsdom mangles File metadata during the Request ->
 * formData() round trip, so the parsed form is supplied directly.
 */
async function upload(userId: string | null, project?: string, count = 1) {
  caller.sessionUserId = userId
  const files = Array.from({ length: count }, (_unused, index) => ({
    name: `shot ${index}.png`,
    type: 'image/png',
    size: PNG.length,
    arrayBuffer: async () => PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength),
  }))
  const request = new Request('http://localhost/api/upload', { method: 'POST' })
  vi.spyOn(request, 'formData').mockResolvedValue({
    getAll: (field: string) => {
      if (field === 'files') return files
      return field === 'projectId' && project !== undefined ? [project] : []
    },
  } as unknown as FormData)
  const response = await POST(request)
  const body = await response.json()
  return { status: response.status, body, files: (body.files ?? []) as Array<{ url: string }> }
}

async function read(userId: string | null, url: string) {
  caller.sessionUserId = userId
  const path = url.replace('/uploads/', '').split('/')
  return (await serve(new Request(`http://localhost${url}`), { params: Promise.resolve({ path }) }))
    .status
}

const storedFiles = async () =>
  existsSync(join(projectDir, 'public', 'uploads'))
    ? readdir(join(projectDir, 'public', 'uploads'))
    : []

describe('an upload that names its project', () => {
  it.each([
    ['its key', PROJECT.key],
    ['its key in another case', PROJECT.key.toLowerCase()],
    ['its id', PROJECT.id],
  ])('is recorded for that project when named by %s', async (_name, project) => {
    const { status, files } = await upload(MEMBER, project)
    expect(status).toBe(200)

    const row = await db.upload.findUniqueOrThrow({
      where: { path: files[0].url.replace('/uploads/', '') },
    })
    expect(row).toMatchObject({ uploaderId: MEMBER, projectId: PROJECT.id })
  })

  it('can be read by every member of the project, before it is attached to anything', async () => {
    const { files } = await upload(MEMBER, PROJECT.key)

    expect(await read(MEMBER, files[0].url)).toBe(200)
    expect(await read(TEAMMATE, files[0].url)).toBe(200)
    expect(await read(ADMIN, files[0].url)).toBe(200)
    expect(await read(OUTSIDER, files[0].url)).toBe(404)
    expect(await read(null, files[0].url)).toBe(401)
  })

  it('records every file of the request', async () => {
    const { files } = await upload(MEMBER, PROJECT.key, 3)
    expect(files).toHaveLength(3)

    const rows = await db.upload.findMany({ where: { uploaderId: MEMBER } })
    expect(rows.map((row) => `/uploads/${row.path}`).sort()).toEqual(files.map((f) => f.url).sort())
    expect(rows.every((row) => row.projectId === PROJECT.id)).toBe(true)
  })

  it('is refused, and nothing is stored, when the uploader is not a member', async () => {
    const { status, body } = await upload(OUTSIDER, PROJECT.key)

    expect(status).toBe(403)
    expect(body.files).toBeUndefined()
    expect(await storedFiles()).toEqual([])
    expect(await db.upload.count({ where: { uploaderId: OUTSIDER } })).toBe(0)
  })

  it('is refused, and nothing is stored, when there is no such project', async () => {
    const { status } = await upload(MEMBER, 'NOSUCHPROJECT')

    expect(status).toBe(404)
    expect(await storedFiles()).toEqual([])
    expect(await db.upload.count({ where: { uploaderId: MEMBER } })).toBe(0)
  })

  it('lets a system admin upload to a project they are not a member of', async () => {
    const { status, files } = await upload(ADMIN, PROJECT.key)
    expect(status).toBe(200)
    expect(await read(TEAMMATE, files[0].url)).toBe(200)
  })
})

describe('an upload that names no project', () => {
  it('is recorded without one and can be read by its uploader only', async () => {
    const { status, files } = await upload(MEMBER)
    expect(status).toBe(200)

    const row = await db.upload.findUniqueOrThrow({
      where: { path: files[0].url.replace('/uploads/', '') },
    })
    expect(row).toMatchObject({ uploaderId: MEMBER, projectId: null })

    expect(await read(MEMBER, files[0].url)).toBe(200)
    expect(await read(TEAMMATE, files[0].url)).toBe(404)
    expect(await read(OUTSIDER, files[0].url)).toBe(404)
    expect(await read(null, files[0].url)).toBe(401)
  })

  it('treats an empty project field as none', async () => {
    const { status, files } = await upload(MEMBER, '')
    expect(status).toBe(200)
    expect(await read(TEAMMATE, files[0].url)).toBe(404)
  })
})

describe('an upload that cannot be recorded', () => {
  it('fails as a whole and leaves no file that nobody could be allowed to read', async () => {
    vi.spyOn(db.upload, 'createMany').mockRejectedValueOnce(new Error('database is down'))

    const { status } = await upload(MEMBER, PROJECT.key, 2)

    expect(status).toBe(500)
    expect(await storedFiles()).toEqual([])
  })
})

it('still refuses a request without a session', async () => {
  const { status } = await upload(null, PROJECT.key)
  expect(status).toBe(401)
  expect(await storedFiles()).toEqual([])
})
