/**
 * The auth helpers throw typed errors, so every route that passes its caught
 * error to handleApiError answers 401 / 403 / 404 instead of 500.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/db', () => ({
  db: {
    user: { findUnique: vi.fn() },
    project: { findUnique: vi.fn() },
    projectMember: { findUnique: vi.fn() },
  },
}))
vi.mock('@/lib/permissions/check', () => ({
  hasPermission: vi.fn(async () => false),
  hasAnyPermission: vi.fn(async () => false),
  isMember: vi.fn(async () => false),
  getEffectivePermissions: vi.fn(async () => ({ permissions: new Set(), isSystemAdmin: false })),
}))

import { ForbiddenError, NotFoundError, UnauthorizedError } from '@/lib/api-errors'
import { handleApiError } from '@/lib/api-utils'
import { auth } from '@/lib/auth'
import { db } from '@/lib/db'
import {
  requireAuth,
  requireMembership,
  requirePermission,
  requireProjectAdmin,
  requireProjectByKey,
  requireProjectMember,
  requireSystemAdmin,
  resolveProjectKey,
} from '../auth-helpers'

const mockAuth = vi.mocked(auth) as unknown as ReturnType<typeof vi.fn>
const mockUser = vi.mocked(db.user.findUnique) as unknown as ReturnType<typeof vi.fn>
const mockProject = vi.mocked(db.project.findUnique) as unknown as ReturnType<typeof vi.fn>
const mockMember = vi.mocked(db.projectMember.findUnique) as unknown as ReturnType<typeof vi.fn>

const USER = {
  id: 'u1',
  username: 'someone',
  email: null,
  name: 'Someone',
  avatar: null,
  isSystemAdmin: false,
  isActive: true,
}

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected the helper to throw')
}

beforeEach(() => {
  vi.clearAllMocks()
  mockAuth.mockResolvedValue({ user: { id: USER.id } })
  mockUser.mockResolvedValue(USER)
  mockProject.mockResolvedValue(null)
  mockMember.mockResolvedValue(null)
})

describe('requireProjectByKey', () => {
  it('throws a NotFoundError that maps to 404 for an unknown project', async () => {
    const error = await caught(() => requireProjectByKey('temp-1766900000000'))

    expect(error).toBeInstanceOf(NotFoundError)
    expect((error as NotFoundError).message).toBe('Project not found')
    const response = handleApiError(error, 'fetch permissions')
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Project not found' })
  })

  it('returns the id for a key (case-insensitive) or an id', async () => {
    mockProject.mockImplementation(async ({ where }: { where: { key?: string; id?: string } }) =>
      where.key === 'PUNT' || where.id === 'project-id' ? { id: 'project-id' } : null,
    )

    expect(await requireProjectByKey('punt')).toBe('project-id')
    expect(await requireProjectByKey('project-id')).toBe('project-id')
    expect(await resolveProjectKey('nope')).toBeNull()
  })
})

describe('requireAuth / requireSystemAdmin', () => {
  it('throws UnauthorizedError (401) without a session', async () => {
    mockAuth.mockResolvedValue(null)

    const error = await caught(() => requireAuth())

    expect(error).toBeInstanceOf(UnauthorizedError)
    expect(handleApiError(error, 'x').status).toBe(401)
  })

  it('throws ForbiddenError (403), not a 500, for a disabled account', async () => {
    mockUser.mockResolvedValue({ ...USER, isActive: false })

    const error = await caught(() => requireAuth())

    expect(error).toBeInstanceOf(ForbiddenError)
    const response = handleApiError(error, 'x')
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'Account disabled' })
  })

  it('throws ForbiddenError (403) when a system admin is required', async () => {
    const error = await caught(() => requireSystemAdmin())

    expect(error).toBeInstanceOf(ForbiddenError)
    expect((error as ForbiddenError).message).toBe('Forbidden: System admin required')
  })
})

describe('project access helpers', () => {
  it.each([
    ['requireProjectMember', () => requireProjectMember('u1', 'p1')],
    ['requireProjectAdmin', () => requireProjectAdmin('u1', 'p1')],
    ['requireMembership', () => requireMembership('u1', 'p1')],
    ['requirePermission', () => requirePermission('u1', 'p1', 'tickets.create' as never)],
  ])('%s throws ForbiddenError (403) for a non-member', async (_name, run) => {
    const error = await caught(run)

    expect(error).toBeInstanceOf(ForbiddenError)
    expect((error as ForbiddenError).message).toMatch(/^Forbidden: /)
    expect(handleApiError(error, 'x').status).toBe(403)
  })
})
