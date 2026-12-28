/**
 * GET /api/projects/[projectId]/sprints/settings carries the system-wide
 * defaults, so project members do not need the admin-only settings endpoint to
 * resolve "use the global default".
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn(async () => ({ id: 'member-1', isSystemAdmin: false })),
  requireProjectByKey: vi.fn(async () => 'project-1'),
  requireMembership: vi.fn(async () => true),
  requirePermission: vi.fn(async () => true),
}))
vi.mock('@/lib/db', () => ({
  db: {
    projectSprintSettings: { findUnique: vi.fn(), upsert: vi.fn() },
  },
}))
vi.mock('@/lib/system-settings', () => ({
  getSystemSettings: vi.fn(),
}))

import { ForbiddenError } from '@/lib/api-errors'
import { requireMembership } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { getSystemSettings } from '@/lib/system-settings'
import { GET, PATCH } from '../route'

const mockFindUnique = vi.mocked(db.projectSprintSettings.findUnique)
const mockUpsert = vi.mocked(db.projectSprintSettings.upsert)
const mockGetSystemSettings = vi.mocked(getSystemSettings)

const params = { params: Promise.resolve({ projectId: 'PROJ' }) }

const SYSTEM_SETTINGS = {
  // What the route may share with project members
  storyPointScale: 'fibonacci',
  defaultSprintDuration: 21,
  defaultAutoCarryOver: false,
  defaultSprintStartTime: '08:30',
  defaultSprintEndTime: '16:30',
  // What it must not
  smtpHost: 'smtp.internal.example',
  emailFromAddress: 'noreply@example.com',
  canonicalRepoUrl: 'https://example.com/repo',
  defaultAgentGuidance: 'secret guidance',
  maxImageSizeMB: 10,
}

const PROJECT_SETTINGS = {
  id: 's1',
  projectId: 'project-1',
  defaultSprintDuration: 14,
  autoCarryOverIncomplete: true,
  doneColumnIds: [],
  defaultStartTime: '09:00',
  defaultEndTime: '17:00',
  storyPointScale: null,
  createdAt: new Date(),
  updatedAt: new Date(),
}

const EXPECTED_DEFAULTS = {
  defaultSprintDuration: 21,
  autoCarryOverIncomplete: false,
  defaultStartTime: '08:30',
  defaultEndTime: '16:30',
  storyPointScale: 'fibonacci',
}

beforeEach(() => {
  vi.clearAllMocks()
  mockGetSystemSettings.mockResolvedValue(SYSTEM_SETTINGS as never)
  mockFindUnique.mockResolvedValue(PROJECT_SETTINGS as never)
  mockUpsert.mockResolvedValue(PROJECT_SETTINGS as never)
})

describe('GET /api/projects/[projectId]/sprints/settings', () => {
  it('returns the system defaults next to the project settings', async () => {
    const response = await GET(new Request('http://localhost/api'), params)

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.storyPointScale).toBeNull()
    expect(body.defaultSprintDuration).toBe(14)
    expect(body.systemDefaults).toEqual(EXPECTED_DEFAULTS)
  })

  it('exposes only the sprint defaults, nothing else from the system settings', async () => {
    const response = await GET(new Request('http://localhost/api'), params)

    const body = await response.json()
    expect(Object.keys(body.systemDefaults).sort()).toEqual(Object.keys(EXPECTED_DEFAULTS).sort())
    const text = JSON.stringify(body)
    expect(text).not.toContain('smtp')
    expect(text).not.toContain('secret guidance')
    expect(text).not.toContain('example.com')
  })

  it('returns them for a legacy project without a settings row', async () => {
    mockFindUnique.mockResolvedValue(null)

    const response = await GET(new Request('http://localhost/api'), params)

    expect(response.status).toBe(200)
    expect((await response.json()).systemDefaults).toEqual(EXPECTED_DEFAULTS)
  })

  it('still requires project membership', async () => {
    vi.mocked(requireMembership).mockRejectedValueOnce(
      new ForbiddenError('Forbidden: Not a project member'),
    )

    const response = await GET(new Request('http://localhost/api'), params)

    expect(response.status).toBe(403)
    expect(mockGetSystemSettings).not.toHaveBeenCalled()
  })
})

describe('PATCH /api/projects/[projectId]/sprints/settings', () => {
  it('answers with the same shape as GET', async () => {
    const response = await PATCH(
      new Request('http://localhost/api', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ storyPointScale: null }),
      }),
      params,
    )

    expect(response.status).toBe(200)
    expect((await response.json()).systemDefaults).toEqual(EXPECTED_DEFAULTS)
  })
})
