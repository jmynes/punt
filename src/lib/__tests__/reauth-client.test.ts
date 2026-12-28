/**
 * Client side of re-authentication: recognising "confirm your password
 * first", asking the server to confirm it, and the per-user requests of the
 * admin Users page.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { patchAdminUser, patchAdminUsers } from '@/lib/admin-user-requests'
import { apiFetch } from '@/lib/base-path'
import { confirmReauth, isReauthRequired } from '@/lib/reauth-client'

vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))

const mockApiFetch = vi.mocked(apiFetch)

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
const REAUTH_REQUIRED = {
  error: 'Password is required to confirm this action',
  reauthRequired: true,
}
const ada = { username: 'ada' }
const bob = { username: 'bob' }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('isReauthRequired', () => {
  it('is true only for a body that says so', () => {
    expect(isReauthRequired(REAUTH_REQUIRED)).toBe(true)
    expect(isReauthRequired({ error: 'Invalid password' })).toBe(false)
    expect(isReauthRequired({ reauthRequired: 'true' })).toBe(false)
    expect(isReauthRequired({ reauthRequired: false })).toBe(false)
    expect(isReauthRequired(null)).toBe(false)
    expect(isReauthRequired(undefined)).toBe(false)
    expect(isReauthRequired('reauthRequired')).toBe(false)
  })
})

describe('confirmReauth', () => {
  it('posts the credentials and the purpose to /api/me/reauth', async () => {
    mockApiFetch.mockResolvedValue(json(200, { success: true }))

    await confirmReauth('admin-users', {
      password: 'pw',
      totpCode: 'AAAAA-00001',
      isRecoveryCode: true,
    })

    expect(mockApiFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockApiFetch.mock.calls[0]
    expect(url).toBe('/api/me/reauth')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(init?.body as string)).toEqual({
      purpose: 'admin-users',
      password: 'pw',
      totpCode: 'AAAAA-00001',
      isRecoveryCode: true,
    })
  })

  it.each([
    [401, { error: 'Invalid password' }, 'Invalid password'],
    [
      429,
      { error: 'Too many requests. Please try again in 15 minutes.' },
      'Too many requests. Please try again in 15 minutes.',
    ],
    [500, 'not json', 'Failed to confirm your password'],
  ])('rejects with what the server said (%i)', async (status, body, message) => {
    mockApiFetch.mockResolvedValue(
      typeof body === 'string' ? new Response(body, { status }) : json(status, body),
    )

    await expect(confirmReauth('admin-users', { password: 'pw' })).rejects.toThrow(message)
  })
})

describe('patchAdminUser', () => {
  it('sends exactly the change, to the user, with the tab id', async () => {
    mockApiFetch.mockResolvedValue(
      json(200, { membershipChanges: { created: ['m1'], promoted: [] } }),
    )

    const result = await patchAdminUser(ada, { isSystemAdmin: true }, 'tab-1')

    const [url, init] = mockApiFetch.mock.calls[0]
    expect(url).toBe('/api/admin/users/ada')
    expect(init?.method).toBe('PATCH')
    expect(init?.headers).toEqual({ 'Content-Type': 'application/json', 'X-Tab-Id': 'tab-1' })
    expect(JSON.parse(init?.body as string)).toEqual({ isSystemAdmin: true })
    expect(result).toEqual({
      user: ada,
      ok: true,
      membershipChanges: { created: ['m1'], promoted: [] },
    })
  })

  it('tells "confirm your password first" apart from other failures', async () => {
    mockApiFetch.mockResolvedValueOnce(json(400, REAUTH_REQUIRED))
    mockApiFetch.mockResolvedValueOnce(json(400, { error: 'Invalid request data' }))
    mockApiFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    mockApiFetch.mockResolvedValueOnce(new Response('Bad gateway', { status: 502 }))

    expect(await patchAdminUser(ada, {}, 'tab-1')).toEqual({
      user: ada,
      ok: false,
      error: 'Password is required to confirm this action',
      reauthRequired: true,
    })
    expect(await patchAdminUser(ada, {}, 'tab-1')).toEqual({
      user: ada,
      ok: false,
      error: 'Invalid request data',
      reauthRequired: false,
    })
    expect(await patchAdminUser(ada, {}, 'tab-1')).toEqual({
      user: ada,
      ok: false,
      error: 'could not reach the server',
      reauthRequired: false,
    })
    expect(await patchAdminUser(ada, {}, 'tab-1')).toEqual({
      user: ada,
      ok: false,
      error: 'request failed (502)',
      reauthRequired: false,
    })
  })
})

describe('patchAdminUsers', () => {
  const respond = (responses: Record<string, () => Response>) =>
    mockApiFetch.mockImplementation(async (input) =>
      responses[String(input).split('/').pop() as string](),
    )

  it('asks for a confirmation only when it kept every user from changing', async () => {
    respond({ ada: () => json(400, REAUTH_REQUIRED), bob: () => json(400, REAUTH_REQUIRED) })

    const { results, reauthRequired } = await patchAdminUsers([ada, bob], { isActive: false }, 't')

    expect(reauthRequired).toBe(true)
    expect(results.map((result) => result.ok)).toEqual([false, false])
  })

  it('does not ask when some users were changed: sending the batch again would repeat them', async () => {
    respond({ ada: () => json(200, {}), bob: () => json(400, REAUTH_REQUIRED) })

    const { results, reauthRequired } = await patchAdminUsers([ada, bob], { isActive: false }, 't')

    expect(reauthRequired).toBe(false)
    expect(results.map((result) => result.ok)).toEqual([true, false])
  })

  it('does not ask because of other failures, or for an empty batch', async () => {
    respond({ ada: () => json(404, { error: 'User not found' }), bob: () => json(200, {}) })

    expect((await patchAdminUsers([ada, bob], {}, 't')).reauthRequired).toBe(false)
    expect((await patchAdminUsers([ada], {}, 't')).reauthRequired).toBe(false)
    expect(await patchAdminUsers([], {}, 't')).toEqual({ results: [], reauthRequired: false })
  })
})
