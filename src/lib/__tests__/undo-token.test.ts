import { createHmac } from 'node:crypto'
import { deflateRawSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { issueUndoToken, UNDO_TOKEN_TTL_MS, UndoTokenError, verifyUndoToken } from '../undo-token'

const BINDING = { kind: 'ticket', projectId: 'project-1', userId: 'user-1', version: 3 } as const
const NOW = Date.UTC(2026, 2, 1, 12, 0, 0)

type Binding = Parameters<typeof verifyUndoToken>[1]

/** Check a token: what it says when it is accepted, or the status it is refused with. */
function verify(token: string, binding: Binding = BINDING, now = NOW) {
  try {
    return verifyUndoToken(token, binding, now)
  } catch (error) {
    if (error instanceof UndoTokenError) return { refused: error.status, message: error.message }
    throw error
  }
}

/** The data of an accepted token, or the status a refused one is answered with. */
function redeem(token: string, binding: Binding = BINDING, now = NOW) {
  const verified = verify(token, binding, now)
  return 'refused' in verified ? verified : verified.data
}

function issue(data: unknown = { ticket: { id: 't1' } }, binding: Binding = BINDING) {
  const token = issueUndoToken(binding, data, NOW)
  if (!token) throw new Error('expected a token')
  return token
}

/** A token as this server signs them, with exactly this envelope. */
function signed(envelope: Record<string, unknown>) {
  const key = createHmac('sha256', 'test-secret-for-undo-tokens')
    .update('punt/undo-token/v1')
    .digest()
  const payload = deflateRawSync(Buffer.from(JSON.stringify(envelope))).toString('base64url')
  const signature = createHmac('sha256', key).update(`u1.${payload}`).digest('base64url')
  return `u1.${payload}.${signature}`
}

beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', 'test-secret-for-undo-tokens')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('undo tokens', () => {
  it('gives back the data it was issued with, to the same user in the same project', () => {
    const data = { ticket: { id: 't1', title: 'Über "quoted" ✓', storyPoints: 0, parentId: null } }
    expect(redeem(issue(data))).toEqual(data)
  })

  it('keeps dates as dates, to the millisecond, wherever they are', () => {
    const data = {
      ticket: { createdAt: new Date('2026-01-02T03:04:05.678Z'), dueDate: null },
      comments: [{ updatedAt: new Date('2025-12-31T23:59:59.999Z') }],
    }

    const back = redeem(issue(data)) as typeof data

    expect(back.ticket.createdAt).toBeInstanceOf(Date)
    expect(back).toEqual(data)
  })

  it('is one opaque string in three parts that is safe in JSON and URLs', () => {
    expect(issue()).toMatch(/^u1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
  })

  it('has an id of its own and says when it expires, so its use can be recorded', () => {
    const first = verify(issue())
    const second = verify(issue())

    expect(first).toMatchObject({
      id: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
      expiresAt: NOW + UNDO_TOKEN_TTL_MS,
    })
    // Two tokens for the same data are two tokens
    expect((second as { id: string }).id).not.toBe((first as { id: string }).id)
    // ...and one token is the same token every time it is read
    const token = issue()
    expect(verify(token)).toEqual(verify(token))
  })

  describe('refuses', () => {
    it('a token whose payload was altered (400)', () => {
      const [version, payload, signature] = issue().split('.')
      const altered = `${payload.slice(0, -2)}${payload.endsWith('AA') ? 'BB' : 'AA'}`

      expect(redeem(`${version}.${altered}.${signature}`)).toEqual({
        refused: 400,
        message: 'This undo is not valid',
      })
    })

    it("a payload of the forger's own, under the signature of a real token (400)", () => {
      const [version, , signature] = issue().split('.')
      const forged = deflateRawSync(
        Buffer.from(
          JSON.stringify({
            i: 'forged-id',
            k: 'ticket',
            p: 'project-1',
            u: 'user-1',
            v: 3,
            e: NOW + 1000,
            d: { ticket: { id: 'forged' } },
          }),
        ),
      ).toString('base64url')

      expect(redeem(`${version}.${forged}.${signature}`)).toMatchObject({ refused: 400 })
    })

    it('a payload signed with another key, including the bare auth secret (400)', () => {
      const [version, payload] = issue().split('.')
      const sign = (key: string) =>
        createHmac('sha256', key).update(`${version}.${payload}`).digest('base64url')

      expect(redeem(`${version}.${payload}.${sign('guess')}`)).toMatchObject({ refused: 400 })
      // The signing key is derived from the secret, not the secret itself
      expect(redeem(`${version}.${payload}.${sign('test-secret-for-undo-tokens')}`)).toMatchObject({
        refused: 400,
      })
    })

    it('a token with its signature removed or cut short (400)', () => {
      const [version, payload, signature] = issue().split('.')

      expect(redeem(`${version}.${payload}.`)).toMatchObject({ refused: 400 })
      expect(redeem(`${version}.${payload}`)).toMatchObject({ refused: 400 })
      expect(redeem(`${version}.${payload}.${signature.slice(0, 10)}`)).toMatchObject({
        refused: 400,
      })
    })

    it('anything that is not a token (400)', () => {
      for (const junk of ['', 'u1', 'u1..', 'a.b.c', 'u2.x.y', '{"ticket":{}}', 'u1.x.y.z']) {
        expect(redeem(junk)).toMatchObject({ refused: 400 })
      }
    })

    it('a token issued to another user (403)', () => {
      expect(redeem(issue(), { ...BINDING, userId: 'user-2' })).toEqual({
        refused: 403,
        message: 'Forbidden: this undo belongs to another user',
      })
    })

    it('a token issued for another project (403)', () => {
      expect(redeem(issue(), { ...BINDING, projectId: 'project-2' })).toEqual({
        refused: 403,
        message: 'Forbidden: this undo belongs to another project',
      })
    })

    it('a token of another kind (400)', () => {
      expect(redeem(issue(), { ...BINDING, kind: 'activity' })).toMatchObject({ refused: 400 })
    })

    it('a token that has expired (410), and accepts it until then', () => {
      const token = issue()

      expect(redeem(token, BINDING, NOW + UNDO_TOKEN_TTL_MS - 1)).toEqual({ ticket: { id: 't1' } })
      expect(redeem(token, BINDING, NOW + UNDO_TOKEN_TTL_MS)).toEqual({
        refused: 410,
        message: 'This undo has expired',
      })
    })

    it('a token whose data has another version than the server writes now (410)', () => {
      const refusal = {
        refused: 410,
        message: 'This undo was made by an earlier version of the app and can no longer be used',
      }

      // Issued before a deploy that changed the shape, redeemed after it
      expect(redeem(issue(), { ...BINDING, version: 4 })).toEqual(refusal)
      // ...and the other way round, while old and new servers run side by side
      expect(redeem(issue(), { ...BINDING, version: 2 })).toEqual(refusal)
      expect(redeem(issue())).toEqual({ ticket: { id: 't1' } })
    })

    it('a token from before tokens had a version and an id (410)', () => {
      const legacy = { k: 'ticket', p: 'project-1', u: 'user-1', e: NOW + 1000, d: { ticket: {} } }

      // A genuine token of this server, so not 400: it is just too old to use
      expect(redeem(signed(legacy))).toMatchObject({ refused: 410 })
      expect(redeem(signed({ ...legacy, v: 3 }))).toMatchObject({ refused: 410 })
      expect(redeem(signed({ ...legacy, v: 3, i: '' }))).toMatchObject({ refused: 410 })
      expect(redeem(signed({ ...legacy, v: 3, i: 'an-id' }))).toEqual({ ticket: {} })
    })

    it('says nothing about versions to a user the token does not belong to', () => {
      const token = issue()

      expect(redeem(token, { ...BINDING, version: 4, userId: 'user-2' })).toMatchObject({
        refused: 403,
      })
      expect(redeem(token, { ...BINDING, version: 4 }, NOW + UNDO_TOKEN_TTL_MS)).toMatchObject({
        message: 'This undo has expired',
      })
    })

    it('a token signed under a secret the server no longer uses (400)', () => {
      const token = issue()
      vi.stubEnv('AUTH_SECRET', 'rotated-secret')

      expect(redeem(token)).toMatchObject({ refused: 400 })
    })
  })

  describe('without a secret', () => {
    beforeEach(() => {
      vi.stubEnv('AUTH_SECRET', '')
    })

    it('issues no token: the action cannot be undone', () => {
      expect(issueUndoToken(BINDING, { ticket: {} }, NOW)).toBeNull()
    })

    it('accepts no token, not even one signed with an empty key', () => {
      const payload = deflateRawSync(Buffer.from('{}')).toString('base64url')
      const signature = createHmac('sha256', '').update(`u1.${payload}`).digest('base64url')

      expect(redeem(`u1.${payload}.${signature}`)).toMatchObject({ refused: 400 })
    })
  })
})
