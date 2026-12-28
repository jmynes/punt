/**
 * A database wipe, a project wipe and an import take access away from users
 * with a tab open: the accounts or the projects their event streams were
 * opened for are gone. These tests run the three routes (database mocked) with
 * streams open and check which of them the route ends.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const ADMIN = { id: 'wipe-admin', username: 'admin', isSystemAdmin: true, isActive: true }
const OTHER = 'wipe-other-user'

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/auth-helpers', () => ({ requireSystemAdmin: vi.fn(async () => ADMIN) }))
// The password confirmation counts wrong guesses in the database (see reauth.ts)
vi.mock('@/lib/rate-limit', () => ({
  consumeRateLimit: vi.fn(async () => ({
    allowed: true,
    remaining: 4,
    resetAt: new Date(),
    refund: async () => {},
  })),
}))
vi.mock('@/lib/password', () => ({
  verifyPassword: vi.fn(async () => true),
  validatePasswordStrength: vi.fn(() => ({ valid: true, errors: [] })),
}))
vi.mock('@/lib/db', () => ({
  db: {
    user: { findUnique: vi.fn(async () => ({ passwordHash: 'hash', totpEnabled: false })) },
    // The wipe itself is not under test
    $transaction: vi.fn(async () => ({})),
  },
}))
vi.mock('@/lib/database-import', () => ({
  parseExportFile: vi.fn(async () => ({ success: true, data: {}, isZip: false, options: {} })),
  importDatabase: vi.fn(async () => ({ success: true })),
}))
vi.mock('@/lib/event-audience', () => ({
  resolveProjectAudience: vi.fn(async () => []),
  resolveUserAudience: vi.fn(async () => ({ admins: [], teammates: [] })),
  resolveSystemAdmins: vi.fn(async () => []),
}))

import { projectEvents } from '@/lib/events'
import { POST as IMPORT } from '../import/route'
import { POST as WIPE } from '../wipe/route'
import { POST as WIPE_PROJECTS } from '../wipe-projects/route'

function post(body: unknown) {
  return new Request('http://localhost/api/admin/database/x', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/** Open streams: another user's two global streams and a project stream, and the admin's own. */
function openStreams() {
  const streams = {
    otherGlobal: vi.fn(),
    otherProject: vi.fn(),
    adminGlobal: vi.fn(),
    adminProject: vi.fn(),
  }
  const unregister = [
    projectEvents.registerStream({ userId: OTHER, close: streams.otherGlobal }),
    projectEvents.registerStream({ userId: OTHER, projectId: 'p1', close: streams.otherProject }),
    projectEvents.registerStream({ userId: ADMIN.id, close: streams.adminGlobal }),
    projectEvents.registerStream({
      userId: ADMIN.id,
      projectId: 'p1',
      close: streams.adminProject,
    }),
  ]
  const received: string[] = []
  unregister.push(
    projectEvents.subscribeUserStream(OTHER, ['database'], (event) =>
      received.push((event as { type: string }).type),
    ),
  )
  return {
    streams,
    received,
    cleanup: () => {
      for (const stop of unregister) stop()
    },
  }
}

const closed = (streams: Record<string, ReturnType<typeof vi.fn>>) =>
  Object.fromEntries(
    Object.entries(streams).map(([name, close]) => [name, close.mock.calls.length]),
  )

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('database operations end the event streams they invalidate', () => {
  it.each([
    [
      'wipe',
      () =>
        WIPE(
          post({
            currentPassword: 'current',
            username: 'newadmin',
            password: 'New-Password-123',
            confirmText: 'WIPE ALL DATA',
          }),
        ),
    ],
    [
      'import',
      () =>
        IMPORT(
          post({
            content: Buffer.from('{}').toString('base64'),
            confirmPassword: 'current',
            confirmText: 'REPLACE ALL DATA',
          }),
        ),
    ],
  ])(
    '%s: every stream ends after the notice, except the global ones of the admin who ran it',
    async (_name, run) => {
      const { streams, received, cleanup } = openStreams()

      const response = await run()
      await projectEvents.whenDelivered()
      cleanup()

      expect(response.status).toBe(200)
      expect(received).toEqual(['database.wiped'])
      expect(closed(streams)).toEqual({
        otherGlobal: 1,
        otherProject: 1,
        // The tab that ran it shows the result and signs itself out
        adminGlobal: 0,
        adminProject: 1,
      })
    },
  )

  it('wipe-projects: every per-project stream ends, the accounts keep their global streams', async () => {
    const { streams, received, cleanup } = openStreams()

    const response = await WIPE_PROJECTS(
      post({ confirmPassword: 'current', confirmText: 'DELETE ALL PROJECTS' }),
    )
    await projectEvents.whenDelivered()
    cleanup()

    expect(response.status).toBe(200)
    expect(received).toEqual(['database.projects.wiped'])
    expect(closed(streams)).toEqual({
      otherGlobal: 0,
      otherProject: 1,
      adminGlobal: 0,
      adminProject: 1,
    })
  })

  it('a refused wipe ends nothing', async () => {
    const { streams, received, cleanup } = openStreams()

    const response = await WIPE(
      post({
        currentPassword: 'current',
        username: 'newadmin',
        password: 'New-Password-123',
        confirmText: 'not the confirmation text',
      }),
    )
    await projectEvents.whenDelivered()
    cleanup()

    expect(response.status).toBe(400)
    expect(received).toEqual([])
    expect(closed(streams)).toEqual({
      otherGlobal: 0,
      otherProject: 0,
      adminGlobal: 0,
      adminProject: 0,
    })
  })
})
