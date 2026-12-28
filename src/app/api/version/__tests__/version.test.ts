/**
 * GET /api/version is for signed-in users (the admin "Repository" page shows
 * it). The proxy lets any request that carries an API-key header through to
 * the handler, so the handler has to check who is asking itself: these tests
 * run the real `requireAuth` against a mocked session, headers and database.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))
vi.mock('next/headers', () => ({ headers: vi.fn() }))
vi.mock('@/lib/db', () => ({
  db: {
    user: { findUnique: vi.fn() },
    agent: { findUnique: vi.fn(async () => null) },
  },
}))

import { headers } from 'next/headers'
import { auth } from '@/lib/auth'
import { db } from '@/lib/db'
import { GET } from '../route'

const mockAuth = vi.mocked(auth) as unknown as ReturnType<typeof vi.fn>
const mockHeaders = vi.mocked(headers) as unknown as ReturnType<typeof vi.fn>
const mockUser = vi.mocked(db.user.findUnique) as unknown as ReturnType<typeof vi.fn>

const USER = {
  id: 'u1',
  username: 'someone',
  email: null,
  name: 'Someone',
  avatar: null,
  isSystemAdmin: false,
  isActive: true,
}

const VERSION_FIELDS = ['version', 'commit', 'commitShort', 'buildTime']

beforeEach(() => {
  vi.clearAllMocks()
  mockHeaders.mockResolvedValue(new Headers())
  mockAuth.mockResolvedValue(null)
  mockUser.mockResolvedValue(null)
})

describe('GET /api/version', () => {
  it('answers a signed-in user with the version', async () => {
    mockAuth.mockResolvedValue({ user: { id: USER.id } })
    mockUser.mockResolvedValue(USER)

    const response = await GET()

    expect(response.status).toBe(200)
    expect(Object.keys(await response.json())).toEqual(VERSION_FIELDS)
  })

  it('answers a valid API key with the version', async () => {
    mockHeaders.mockResolvedValue(new Headers({ 'X-MCP-API-Key': `mcp_${'a'.repeat(64)}` }))
    mockUser.mockResolvedValue(USER)

    const response = await GET()

    expect(response.status).toBe(200)
    expect(Object.keys(await response.json())).toEqual(VERSION_FIELDS)
  })

  it.each([
    ['an API key nobody has', `mcp_${'0'.repeat(64)}`],
    ['a header that is not a key at all', 'anything'],
  ])('refuses %s', async (_label, key) => {
    mockHeaders.mockResolvedValue(new Headers({ 'X-MCP-API-Key': key }))

    const response = await GET()

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Unauthorized' })
  })

  it('refuses a request with no session and no key', async () => {
    const response = await GET()

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Unauthorized' })
  })
})
