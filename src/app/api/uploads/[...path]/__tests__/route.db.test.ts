/**
 * Who may read a file under /uploads/ (real handlers, real test database;
 * only the request's session and headers are mocked, and the uploads
 * directory is a sandbox).
 *
 * Avatars and branding are public. Every other file is served to a signed-in
 * user (or API key) who can see the project the file belongs to, as recorded
 * in its Upload row. A file without a project goes to its uploader only, a
 * file without a row to system admins only. Everybody else gets 404, and a
 * request with no credentials at all gets 401: never the file.
 */

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const caller = vi.hoisted(() => ({ sessionUserId: null as string | null, apiKey: '' }))

vi.mock('next/headers', () => ({
  headers: vi.fn(
    async () => new Headers(caller.apiKey ? { 'X-MCP-API-Key': caller.apiKey } : undefined),
  ),
}))
vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => (caller.sessionUserId ? { user: { id: caller.sessionUserId } } : null)),
}))

import { GET, HEAD } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const ADMIN = 'upacc-admin'
const OWNER = 'upacc-owner'
const MEMBER = 'upacc-member'
const OUTSIDER = 'upacc-outsider'
const DISABLED = 'upacc-disabled'
const USERS = [ADMIN, OWNER, MEMBER, OUTSIDER, DISABLED]

const PROJECT_A = 'upacc-project-a'
const PROJECT_B = 'upacc-project-b'

/** Stored names, the way POST /api/upload makes them. */
const IN_A = 'spec-1700000000001-aaaaaa.png'
const IN_B = 'plan-1700000000002-bbbbbb.png'
const NO_PROJECT = 'draft-1700000000003-cccccc.png'
const UNOWNED = 'old-1700000000004-dddddd.png'
const NO_ROW = 'stray-1700000000005-eeeeee.png'
const NOT_ON_DISK = 'gone-1700000000006-ffffff.png'

const keyOf = (userId: string) => `mcp_${createHash('sha256').update(userId).digest('hex')}`
const hashed = (key: string) => createHash('sha256').update(key).digest('hex')

let projectDir: string

async function cleanup() {
  await db.upload.deleteMany({ where: { path: { contains: '-17000000000' } } })
  await db.project.deleteMany({ where: { id: { in: [PROJECT_A, PROJECT_B] } } })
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
      isActive: id !== DISABLED,
      mcpApiKey: hashed(keyOf(id)),
    })),
  })
  for (const [id, key, members] of [
    [PROJECT_A, 'UPACCA', [OWNER, MEMBER, DISABLED]],
    [PROJECT_B, 'UPACCB', [OUTSIDER]],
  ] as const) {
    await db.project.create({ data: { id, name: id, key } })
    const role = await db.role.create({
      data: { name: 'Member', projectId: id, position: 1, permissions: [] },
    })
    await db.projectMember.createMany({
      data: members.map((userId) => ({ userId, projectId: id, roleId: role.id })),
    })
  }
  await db.upload.createMany({
    data: [
      { path: IN_A, uploaderId: MEMBER, projectId: PROJECT_A },
      { path: IN_B, uploaderId: OUTSIDER, projectId: PROJECT_B },
      { path: NO_PROJECT, uploaderId: MEMBER, projectId: null },
      { path: UNOWNED, uploaderId: null, projectId: null },
      { path: NOT_ON_DISK, uploaderId: MEMBER, projectId: PROJECT_A },
    ],
  })
})

afterAll(cleanup)

beforeEach(async () => {
  // Upload routes read <cwd>/public/uploads; point cwd at a sandbox
  projectDir = await mkdtemp(join(tmpdir(), 'punt-upload-access-'))
  const uploads = join(projectDir, 'public', 'uploads')
  await mkdir(join(uploads, 'avatars'), { recursive: true })
  await mkdir(join(uploads, 'branding'), { recursive: true })
  await mkdir(join(uploads, 'other'), { recursive: true })
  for (const name of [IN_A, IN_B, NO_PROJECT, UNOWNED, NO_ROW]) {
    await writeFile(join(uploads, name), `bytes of ${name}`)
  }
  await writeFile(join(uploads, 'avatars', 'a.webp'), 'avatar')
  await writeFile(join(uploads, 'branding', 'logo.webp'), 'logo')
  await writeFile(join(uploads, 'other', 'nested.png'), 'nested')
  await writeFile(join(projectDir, 'public', 'outside.txt'), 'outside')
  vi.spyOn(process, 'cwd').mockReturnValue(projectDir)
  caller.sessionUserId = null
  caller.apiKey = ''
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(projectDir, { recursive: true, force: true })
})

type Caller = { session?: string; key?: string }

async function fetchUpload(path: string[], who: Caller = {}, init?: RequestInit) {
  caller.sessionUserId = who.session ?? null
  caller.apiKey = who.key ? keyOf(who.key) : ''
  const handler = init?.method === 'HEAD' ? HEAD : GET
  return handler(new Request(`http://localhost/uploads/${path.join('/')}`, init), {
    params: Promise.resolve({ path }),
  })
}

const status = async (path: string[], who: Caller = {}) => (await fetchUpload(path, who)).status

describe('public files', () => {
  it.each([
    ['an avatar', ['avatars', 'a.webp'], 'avatar'],
    ['the logo', ['branding', 'logo.webp'], 'logo'],
  ])('%s is served without a session', async (_name, path, content) => {
    const response = await fetchUpload(path)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(content)
  })

  it('answers 404, not 401, for a public path that does not exist', async () => {
    expect(await status(['avatars', 'missing.webp'])).toBe(404)
    expect(await status(['branding', 'missing.webp'])).toBe(404)
  })

  it('may be kept by caches for a long time', async () => {
    const response = await fetchUpload(['avatars', 'a.webp'])
    expect(response.headers.get('Cache-Control')).toBe('private, max-age=31536000, immutable')
  })
})

describe('a request with no credentials', () => {
  it.each([
    ['a project file', [IN_A]],
    ['a file without a project', [NO_PROJECT]],
    ['a file without a row', [NO_ROW]],
    ['a path that does not exist', ['nothing-here.png']],
  ])('gets 401 and no content for %s', async (_name, path) => {
    const response = await fetchUpload(path)
    expect(response.status).toBe(401)
    expect(await response.text()).toBe('')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    // Not a redirect to the login page: an <img> would get HTML with status 200
    expect(response.headers.get('Location')).toBeNull()
  })

  it('gets 401 with an API key that is not valid', async () => {
    caller.apiKey = `mcp_${'0'.repeat(64)}`
    const response = await GET(new Request(`http://localhost/uploads/${IN_A}`), {
      params: Promise.resolve({ path: [IN_A] }),
    })
    expect(response.status).toBe(401)
  })

  it('gets 401 for the session of a disabled account', async () => {
    expect(await status([IN_A], { session: DISABLED })).toBe(401)
    expect(await status([IN_A], { key: DISABLED })).toBe(401)
  })
})

describe('a file that belongs to a project', () => {
  it.each([
    ['a member', { session: MEMBER }],
    ['another member (not the uploader)', { session: OWNER }],
    ['a system admin, who sees every project', { session: ADMIN }],
    ["a member's API key", { key: MEMBER }],
  ])('is served to %s', async (_name, who) => {
    const response = await fetchUpload([IN_A], who)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(`bytes of ${IN_A}`)
  })

  it.each([
    ['a signed-in user who is not a member', { session: OUTSIDER }],
    ['the API key of a user who is not a member', { key: OUTSIDER }],
  ])('is 404 with no content for %s', async (_name, who) => {
    const response = await fetchUpload([IN_A], who)
    expect(response.status).toBe(404)
    expect(await response.text()).toBe('')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })

  it('answers a non-member exactly as it answers for a file that does not exist', async () => {
    const denied = await fetchUpload([IN_A], { session: OUTSIDER })
    const missing = await fetchUpload(['nothing-here.png'], { session: OUTSIDER })
    expect(denied.status).toBe(missing.status)
    expect([...denied.headers]).toEqual([...missing.headers])
  })

  it('is not served to its uploader once they have left the project', async () => {
    const role = await db.role.findFirstOrThrow({ where: { projectId: PROJECT_A } })
    await db.projectMember.delete({
      where: { userId_projectId: { userId: MEMBER, projectId: PROJECT_A } },
    })
    try {
      expect(await status([IN_A], { session: MEMBER })).toBe(404)
    } finally {
      await db.projectMember.create({
        data: { userId: MEMBER, projectId: PROJECT_A, roleId: role.id },
      })
    }
  })

  it('follows the Upload row, not the name: a member of B cannot read a file of A', async () => {
    expect(await status([IN_B], { session: OUTSIDER })).toBe(200)
    expect(await status([IN_B], { session: MEMBER })).toBe(404)
  })

  it('is 404 for a member when the stored file is gone', async () => {
    expect(await status([NOT_ON_DISK], { session: MEMBER })).toBe(404)
  })

  it('answers HEAD under the same rule', async () => {
    const allowed = await fetchUpload([IN_A], { session: MEMBER }, { method: 'HEAD' })
    expect(allowed.status).toBe(200)
    expect(allowed.body).toBeNull()
    expect((await fetchUpload([IN_A], { session: OUTSIDER }, { method: 'HEAD' })).status).toBe(404)
    expect((await fetchUpload([IN_A], {}, { method: 'HEAD' })).status).toBe(401)
  })
})

describe('a file that belongs to no project', () => {
  it('is served to the user who uploaded it', async () => {
    expect(await status([NO_PROJECT], { session: MEMBER })).toBe(200)
    expect(await status([NO_PROJECT], { key: MEMBER })).toBe(200)
  })

  it('is served to nobody else, in their projects or not', async () => {
    expect(await status([NO_PROJECT], { session: OWNER })).toBe(404)
    expect(await status([NO_PROJECT], { session: OUTSIDER })).toBe(404)
  })

  it('with no uploader either (unresolved by the backfill) goes to system admins only', async () => {
    expect(await status([UNOWNED], { session: ADMIN })).toBe(200)
    expect(await status([UNOWNED], { session: MEMBER })).toBe(404)
    expect(await status([UNOWNED], { session: OWNER })).toBe(404)
  })

  it('with no Upload row at all goes to system admins only', async () => {
    expect(await status([NO_ROW], { session: ADMIN })).toBe(200)
    expect(await status([NO_ROW], { key: ADMIN })).toBe(200)
    expect(await status([NO_ROW], { session: MEMBER })).toBe(404)
    expect(await status([NO_ROW], { session: OUTSIDER })).toBe(404)
  })
})

describe('demo mode', () => {
  // Demo mode signs everybody in as an admin and has no database: without its
  // own answer every file on the server's disk would be served to anyone
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'true')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('serves no private file, whoever asks', async () => {
    for (const who of [{}, { session: MEMBER }, { session: ADMIN }, { key: MEMBER }]) {
      const response = await fetchUpload([IN_A], who)
      expect(response.status).toBe(404)
      expect(response.headers.get('Cache-Control')).toBe('no-store')
      expect(await response.text()).toBe('')
    }
    expect(await status([NO_ROW], { session: ADMIN })).toBe(404)
  })

  it('still serves avatars and the logo', async () => {
    expect(await status(['avatars', 'a.webp'])).toBe(200)
    expect(await status(['branding', 'logo.webp'])).toBe(200)
  })
})

describe('the path is looked up exactly as stored', () => {
  it.each([
    ['parent directory', ['..', 'outside.txt']],
    ['parent directory after a public folder', ['avatars', '..', IN_A]],
    ['parent directory out of a public folder', ['avatars', '..', '..', 'outside.txt']],
    ['encoded slash kept in one segment', [`avatars/../${IN_A}`]],
    ['encoded slash into a public folder', ['avatars/a.webp']],
    ['backslash', [`avatars\\..\\${IN_A}`]],
    ['absolute path', ['', 'etc', 'passwd']],
    ['absolute path in one segment', ['/etc/passwd']],
    ['empty path', []],
    ['hidden file', ['.env']],
    ['NUL byte', [`${IN_A}\0.png`]],
  ])('%s is never served, to anyone', async (_name, path) => {
    for (const who of [{}, { session: OUTSIDER }, { session: MEMBER }, { session: ADMIN }]) {
      const response = await fetchUpload(path, who)
      expect([401, 404]).toContain(response.status)
      expect(await response.text()).toBe('')
    }
  })

  it('does not treat another case of a stored name as that file', async () => {
    expect(await status([IN_A.toUpperCase()], { session: MEMBER })).toBe(404)
    expect(await status([IN_A.replace('spec', 'Spec')], { session: MEMBER })).toBe(404)
  })

  it('does not treat another case of a public folder as public', async () => {
    expect(await status(['Avatars', 'a.webp'])).toBe(401)
    expect(await status(['AVATARS', 'a.webp'], { session: MEMBER })).toBe(404)
    expect(await status(['Branding', 'logo.webp'])).toBe(401)
  })

  it('does not serve a private file through a public folder name', async () => {
    // A row whose path merely starts like the public folders is still private
    expect(await status(['avatars.png'])).toBe(401)
    expect(await status(['other', 'nested.png'])).toBe(401)
    expect(await status(['other', 'nested.png'], { session: MEMBER })).toBe(404)
  })

  it('does not match rows by pattern: % and _ are literal', async () => {
    expect(await status(['%'], { session: MEMBER })).toBe(404)
    expect(await status([IN_A.replace('spec', '____')], { session: MEMBER })).toBe(404)
  })
})

describe('a file that is served', () => {
  it('is revalidated on every use and never stored by a shared cache', async () => {
    const response = await fetchUpload([IN_A], { session: MEMBER })
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache')
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(response.headers.get('ETag')).toMatch(/^"[0-9a-f-]+"$/)
  })

  it('answers 304 to a current validator only after the access check', async () => {
    const first = await fetchUpload([IN_A], { session: MEMBER })
    const etag = first.headers.get('ETag') as string
    const headers = { 'If-None-Match': etag }

    const revalidated = await fetchUpload([IN_A], { session: MEMBER }, { headers })
    expect(revalidated.status).toBe(304)
    expect(await revalidated.text()).toBe('')

    // Somebody who may not read it learns nothing from holding a validator
    expect((await fetchUpload([IN_A], { session: OUTSIDER }, { headers })).status).toBe(404)
    expect((await fetchUpload([IN_A], {}, { headers })).status).toBe(401)
  })

  it('still answers range requests (video seeking)', async () => {
    const response = await fetchUpload(
      [IN_A],
      { session: MEMBER },
      { headers: { Range: 'bytes=0-4' } },
    )
    expect(response.status).toBe(206)
    expect(response.headers.get('Content-Range')).toBe(`bytes 0-4/${`bytes of ${IN_A}`.length}`)
    expect(await response.text()).toBe('bytes')
  })
})
