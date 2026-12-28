/**
 * Integration tests for the confirmation that sensitive admin actions on a
 * user require (real test database; only the session is mocked).
 *
 * PATCH /api/admin/users/[username] used to trust the client: a request that
 * said `skipReauth: true` was not asked for the admin's password, and a
 * password reset was never checked at all. Nothing in a request may waive the
 * confirmation: it is either fresh credentials or a grant the server issued
 * (see reauth-grant.db.test.ts for the grant).
 */

import bcrypt from 'bcryptjs'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const ADMIN_ID = 'punt456-bypass-admin'
const TARGET_ID = 'punt456-bypass-target'
const TARGET_USERNAME = 'punt456-bypass-target'
const PASSWORD = 'Correct-Horse-456'
const TARGET_PASSWORD = 'Target-Password-456'
const NEW_PASSWORD = 'Brand-New-Password-456'
// The app hashes with 12 rounds; 4 keeps these tests fast and verifies the same way.
const BCRYPT_TEST_ROUNDS = 4

vi.mock('@/lib/auth-helpers', () => {
  const admin = {
    id: 'punt456-bypass-admin',
    username: 'punt456-bypass-admin',
    isSystemAdmin: true,
    isActive: true,
  }
  return {
    requireAuth: vi.fn(async () => admin),
    requireSystemAdmin: vi.fn(async () => admin),
    // These requests carry no browser session, so no grant can apply
    getSessionBinding: vi.fn(async () => null),
  }
})

import { PATCH } from '@/app/api/admin/users/[username]/route'
import { db } from '@/lib/db'

// Each test makes several round trips to a database that other test runs may share.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

async function patchTarget(body: Record<string, unknown>) {
  const response = await PATCH(
    new Request(`http://localhost/api/admin/users/${TARGET_USERNAME}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ username: TARGET_USERNAME }) },
  )
  return { status: response.status, body: await response.json() }
}

const target = () => db.user.findUniqueOrThrow({ where: { id: TARGET_ID } })

async function cleanup() {
  await db.rateLimit.deleteMany()
  await db.user.deleteMany({ where: { id: { in: [ADMIN_ID, TARGET_ID] } } })
}

beforeEach(async () => {
  vi.stubEnv('AUTH_SECRET', 'test-auth-secret-value')
  await cleanup()
  await db.user.createMany({
    data: [
      {
        id: ADMIN_ID,
        username: 'punt456-bypass-admin',
        name: 'Admin',
        passwordHash: await bcrypt.hash(PASSWORD, BCRYPT_TEST_ROUNDS),
        isSystemAdmin: true,
      },
      {
        id: TARGET_ID,
        username: TARGET_USERNAME,
        name: 'Target',
        passwordHash: await bcrypt.hash(TARGET_PASSWORD, BCRYPT_TEST_ROUNDS),
      },
    ],
  })
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await cleanup()
})

describe('PATCH /api/admin/users/[username]: nothing in the request waives the confirmation', () => {
  it.each([
    ['disable a user', { isActive: false }],
    ['enable a user', { isActive: true }],
    ['make a user an admin', { isSystemAdmin: true }],
    ['remove admin from a user', { isSystemAdmin: false }],
    ['undo a "Remove admin"', { isSystemAdmin: true, keepMemberships: true }],
    [
      'undo a "Make admin"',
      { isSystemAdmin: false, revertMemberships: { created: [], promoted: [] } },
    ],
  ])('refuses to %s on the strength of skipReauth', async (_name, change) => {
    const before = await target()

    const response = await patchTarget({ ...change, skipReauth: true })

    expect(response.status).toBe(400)
    expect(response.body).toEqual({
      error: 'Password is required to confirm this action',
      reauthRequired: true,
    })
    expect(await target()).toEqual(before)
  })

  it.each([
    ['skipReauth', { skipReauth: true }],
    ['skipConfirm', { skipConfirm: true }],
    ['an empty password', { confirmPassword: '' }],
    ['a password that is not a string', { confirmPassword: true }],
    ['reauthRequired: false', { reauthRequired: false }],
  ])('refuses a privilege change that sends %s instead of credentials', async (_name, extra) => {
    const response = await patchTarget({ isSystemAdmin: true, ...extra })

    expect(response.status).toBe(400)
    expect((await target()).isSystemAdmin).toBe(false)
  })

  it('still refuses a wrong password and accepts the right one', async () => {
    const wrong = await patchTarget({ isActive: false, confirmPassword: 'not-the-password' })
    expect(wrong.status).toBe(401)
    expect(wrong.body).toEqual({ error: 'Invalid password' })
    expect((await target()).isActive).toBe(true)

    const right = await patchTarget({ isActive: false, confirmPassword: PASSWORD })
    expect(right.status).toBe(200)
    expect((await target()).isActive).toBe(false)
  })

  it('leaves changes that never asked for a confirmation alone', async () => {
    const response = await patchTarget({ name: 'Renamed Target' })

    expect(response.status).toBe(200)
    expect((await target()).name).toBe('Renamed Target')
  })
})

describe('PATCH /api/admin/users/[username]: password reset', () => {
  it('refuses to reset a password without the admin confirming theirs', async () => {
    const before = await target()

    const response = await patchTarget({ password: NEW_PASSWORD })

    expect(response.status).toBe(400)
    expect(response.body).toEqual({
      error: 'Password is required to confirm this action',
      reauthRequired: true,
    })
    expect(await target()).toEqual(before)
  })

  it('refuses to reset a password when the admin confirms with a wrong one', async () => {
    const before = await target()

    const response = await patchTarget({
      password: NEW_PASSWORD,
      confirmPassword: 'not-the-password',
    })

    expect(response.status).toBe(401)
    expect(await target()).toEqual(before)
  })

  it('refuses skipReauth for a password reset as well', async () => {
    const before = await target()

    const response = await patchTarget({ password: NEW_PASSWORD, skipReauth: true })

    expect(response.status).toBe(400)
    expect(await target()).toEqual(before)
  })

  it('resets the password once the admin has confirmed theirs', async () => {
    const response = await patchTarget({ password: NEW_PASSWORD, confirmPassword: PASSWORD })

    expect(response.status).toBe(200)
    const after = await target()
    expect(await bcrypt.compare(NEW_PASSWORD, after.passwordHash ?? '')).toBe(true)
    expect(after.passwordChangedAt).not.toBeNull()
  })

  it('leaves the marker of the last accepted authenticator code alone', async () => {
    // The marker is what stops the code of the current 30-second step from
    // being accepted twice. Clearing it would let that code be replayed.
    const lastUsedAt = new Date(Math.floor(Date.now() / 30_000) * 30_000)
    await db.user.update({ where: { id: TARGET_ID }, data: { totpLastUsedAt: lastUsedAt } })

    const response = await patchTarget({ password: NEW_PASSWORD, confirmPassword: PASSWORD })

    expect(response.status).toBe(200)
    expect((await target()).totpLastUsedAt).toEqual(lastUsedAt)
  })
})
