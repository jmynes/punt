/**
 * Bulk permanent delete from Admin > Users goes out as one request that
 * carries the admin's password and second factor (PUNT-469).
 *
 * It used to verify the password once and then send one DELETE per user with
 * the password only: an admin with two-factor authentication could not delete
 * anybody that way, and one code can never confirm more than one request.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/base-path'
import { deleteAdminUsers } from '../admin-user-requests'

vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))

const mockApiFetch = vi.mocked(apiFetch)
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

beforeEach(() => {
  vi.clearAllMocks()
})

describe('deleteAdminUsers', () => {
  it('sends every user in one request, with the password and the code', async () => {
    const results = [
      { username: 'ada', deleted: true, id: 'u1' },
      { username: 'bob', deleted: false, error: 'This user is the only owner of project X.' },
    ]
    mockApiFetch.mockResolvedValue(json({ results }))

    const outcome = await deleteAdminUsers(
      ['ada', 'bob'],
      { password: 'secret', totpCode: '123456', isRecoveryCode: false },
      'tab-1',
    )

    expect(mockApiFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockApiFetch.mock.calls[0]
    expect(url).toBe('/api/admin/users')
    expect(init?.method).toBe('DELETE')
    expect(init?.headers).toMatchObject({ 'X-Tab-Id': 'tab-1' })
    expect(JSON.parse(init?.body as string)).toEqual({
      usernames: ['ada', 'bob'],
      confirmPassword: 'secret',
      totpCode: '123456',
      isRecoveryCode: false,
    })
    expect(outcome).toEqual(results)
  })

  it.each([
    [401, { error: 'Invalid password' }, 'Invalid password'],
    [401, { error: '2FA code required', requires2fa: true }, '2FA code required'],
    [429, { error: 'Too many requests. Please try again in 5 minutes.' }, 'Too many requests'],
    [500, null, 'Failed to delete users'],
  ])('rejects with the server’s message when it answers %i', async (status, body, message) => {
    mockApiFetch.mockResolvedValue(
      body === null ? new Response('oops', { status }) : json(body, status),
    )

    await expect(deleteAdminUsers(['ada'], { password: 'x' }, 'tab-1')).rejects.toThrow(message)
  })
})
