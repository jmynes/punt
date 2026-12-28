/**
 * A project uses the global story point scale until it is given its own
 * (ProjectSprintSettings.storyPointScale is NULL: "use the default"). Creating
 * a project copied the global scale of that moment into the project, which
 * made it the project's own: later changes of the global default no longer
 * reached it.
 *
 * Real test database and real handlers; the session and the rate limiter are
 * mocked.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { getSystemSettings, updateSystemSettingsRow } from '@/lib/system-settings'

const ACTOR_ID = 'new-project-scale-actor'
const KEY = 'NPSCALE'

vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => ({ user: { id: 'new-project-scale-actor' } })),
}))
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers()),
}))
vi.mock('@/lib/rate-limit', () => ({
  consumeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 99, resetAt: new Date() })),
  getClientIp: vi.fn(() => '127.0.0.1'),
}))

import { GET as SPRINT_SETTINGS } from '../[projectId]/sprints/settings/route'
import { POST as PROJECT_CREATE } from '../route'

async function cleanup() {
  await db.project.deleteMany({ where: { key: KEY } })
  await db.user.deleteMany({ where: { id: ACTOR_ID } })
}

const sprintSettings = async () =>
  (await SPRINT_SETTINGS(new Request('http://localhost/api/x'), {
    params: Promise.resolve({ projectId: KEY }),
  }).then((response) => response.json())) as {
    storyPointScale: string | null
    systemDefaults: { storyPointScale: string }
  }

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })

describe('the story point scale of a new project', () => {
  let globalScaleBefore: string

  beforeAll(async () => {
    globalScaleBefore = (await getSystemSettings()).storyPointScale
  })

  beforeEach(async () => {
    await cleanup()
    await db.user.create({
      data: { id: ACTOR_ID, username: ACTOR_ID, name: 'Actor', isSystemAdmin: true },
    })
  })

  afterAll(async () => {
    await cleanup()
    await updateSystemSettingsRow({ storyPointScale: globalScaleBefore })
  })

  it('is not stored in the project: the project follows the global default', async () => {
    await updateSystemSettingsRow({ storyPointScale: 'fibonacci' })

    const created = await PROJECT_CREATE(
      new Request('http://localhost/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Scale', key: KEY, color: '#123456' }),
      }),
    )
    expect(created.status).toBe(201)

    const row = await db.projectSprintSettings.findFirst({ where: { project: { key: KEY } } })
    expect(row).not.toBeNull()
    expect(row?.storyPointScale).toBeNull()
    expect(await sprintSettings()).toMatchObject({
      storyPointScale: null,
      systemDefaults: { storyPointScale: 'fibonacci' },
    })

    // The administrator changes the global default: the project follows
    await updateSystemSettingsRow({ storyPointScale: 'sequential' })

    expect(await sprintSettings()).toMatchObject({
      storyPointScale: null,
      systemDefaults: { storyPointScale: 'sequential' },
    })
  })
})
