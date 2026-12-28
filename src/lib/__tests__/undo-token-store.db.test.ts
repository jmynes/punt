/**
 * The record of used undo tokens (real test database).
 *
 * The record lives in the rate-limit table. These tests pin down what the
 * restore endpoints rely on: a token is claimed once, by one transaction, a
 * claim that is rolled back is no claim, and the sweep of that table leaves a
 * record alone until its token has expired.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { cleanupExpiredRateLimits } from '@/lib/rate-limit'
import { claimUndoTokens, USED_UNDO_TOKEN_ENDPOINT } from '@/lib/undo-token-store'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const HOUR = 60 * 60 * 1000
const P = 'undo-store-test'
const token = (name: string, expiresAt = Date.now() + 24 * HOUR) => ({
  id: `${P}-${name}`,
  expiresAt,
})

const recorded = () =>
  db.rateLimit.findMany({
    where: { endpoint: USED_UNDO_TOKEN_ENDPOINT, identifier: { contains: P } },
    orderBy: { identifier: 'asc' },
  })

const claim = (tokens: Array<{ id: string; expiresAt: number }>) =>
  db.$transaction(async (tx) => [...(await claimUndoTokens(tx, tokens))].sort())

async function cleanup() {
  await db.rateLimit.deleteMany({ where: { identifier: { contains: P } } })
}

beforeEach(cleanup)
afterAll(cleanup)

describe('claimUndoTokens', () => {
  it('claims a token the first time and reports it as used every time after', async () => {
    const a = token('a')

    expect(await claim([a])).toEqual([])
    expect(await claim([a])).toEqual([a.id])
    expect(await claim([a, token('b')])).toEqual([a.id])
    expect(await claim([])).toEqual([])
    expect(await recorded()).toHaveLength(2)
  })

  it('keeps the record under a name no rate limit uses, until the token expires', async () => {
    const a = token('a', Date.UTC(2031, 0, 2, 3, 4, 5, 678))

    await claim([a])

    expect(await recorded()).toEqual([
      expect.objectContaining({
        identifier: `undo-token:${a.id}`,
        endpoint: 'undo-token/used',
        windowStart: new Date(a.expiresAt),
      }),
    ])
  })

  it('claims nothing when the transaction is rolled back', async () => {
    const a = token('a')

    await expect(
      db.$transaction(async (tx) => {
        await claimUndoTokens(tx, [a])
        throw new Error('the work failed')
      }),
    ).rejects.toThrow('the work failed')

    expect(await recorded()).toEqual([])
    expect(await claim([a])).toEqual([])
  })

  it('lets exactly one of several transactions claim the same token', async () => {
    const a = token('a')
    const b = token('b')

    // The same two tokens in both orders: neither waits for the other for ever
    const outcomes = await Promise.all([claim([a, b]), claim([b, a]), claim([a, b]), claim([b, a])])

    const winners = outcomes.filter((used) => used.length === 0)
    expect(winners).toHaveLength(1)
    expect(outcomes.filter((used) => used.length === 2)).toHaveLength(3)
  })

  it('lets a second transaction claim a token whose first claim was rolled back while it waited', async () => {
    const a = token('a')
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })

    const first = db
      .$transaction(async (tx) => {
        await claimUndoTokens(tx, [a])
        await held
        throw new Error('the work failed')
      })
      .catch(() => 'rolled back')
    // Give the first transaction time to take the token, then ask for it
    await new Promise((resolve) => setTimeout(resolve, 300))
    const second = claim([a])
    await new Promise((resolve) => setTimeout(resolve, 300))
    release()

    expect(await first).toBe('rolled back')
    expect(await second).toEqual([])
  })
})

describe('the rate-limit sweep and the record of used tokens', () => {
  it('keeps the record of a token that can still be used, and drops it once the token has expired', async () => {
    const live = token('live', Date.now() + HOUR)
    const expired = token('expired', Date.now() - 1000)
    await claim([live, expired])

    await cleanupExpiredRateLimits()

    expect((await recorded()).map((row) => row.identifier)).toEqual([`undo-token:${live.id}`])
    // The token that is still valid is still used
    expect(await claim([live])).toEqual([live.id])
  })
})
