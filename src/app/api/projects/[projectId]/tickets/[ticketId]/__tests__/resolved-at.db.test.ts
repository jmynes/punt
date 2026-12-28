/**
 * When a ticket was resolved is the server's to say (real test database, real
 * permission checks, only the session is mocked).
 *
 * `resolvedAt` follows the resolution: set when a ticket becomes resolved,
 * cleared when it is reopened. PATCH used to accept it from the request as
 * well, so a member could date a resolution at will. The web client still
 * sends the field with its edits and undos; it is ignored, not refused.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { type FixtureUser, jsonRequest, memberProject } from '@/__tests__/utils/member-project'
import { db } from '@/lib/db'

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))

const session = vi.hoisted(() => ({ user: null as FixtureUser | null }))

vi.mock('@/lib/auth-helpers', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/auth-helpers')>()
  return {
    ...original,
    requireAuth: vi.fn(async () => {
      if (!session.user) throw new Error('Unauthorized')
      return { ...session.user, email: null, avatar: null, isActive: true }
    }),
  }
})

import { PATCH } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const fixture = memberProject('resolved-at', 'RSLVD')
const { mallory, key: KEY } = fixture

const LONG_AGO = '2020-01-01T00:00:00.000Z'
const RESOLVED_BEFORE = new Date('2026-03-04T05:06:07.000Z')

async function patch(ticketId: string, body: unknown) {
  const response = await PATCH(jsonRequest(body, 'PATCH'), {
    params: Promise.resolve({ projectId: KEY, ticketId }),
  })
  return { status: response.status, body: await response.json() }
}

const stored = (ticketId: string) =>
  db.ticket.findUniqueOrThrow({
    where: { id: ticketId },
    select: { resolution: true, resolvedAt: true, columnId: true },
  })

beforeEach(async () => {
  await fixture.seed()
  session.user = mallory
})

afterAll(async () => {
  await fixture.cleanup()
})

describe('PATCH /tickets/[ticketId] does not take resolvedAt from the request', () => {
  it('dates a resolution now, whatever date the request names', async () => {
    const open = await fixture.ticket('open', 1, mallory)
    const before = Date.now()

    const { status, body } = await patch(open, { resolution: 'Done', resolvedAt: LONG_AGO })

    expect(status).toBe(200)
    const { resolution, resolvedAt } = await stored(open)
    expect(resolution).toBe('Done')
    expect(resolvedAt?.getTime()).toBeGreaterThanOrEqual(before - 1000)
    expect(new Date(body.resolvedAt).getTime()).toBe(resolvedAt?.getTime())
  })

  it('dates a move to a done column now, whatever date the request names', async () => {
    const open = await fixture.ticket('open', 1, mallory)
    const before = Date.now()

    const { status } = await patch(open, { columnId: fixture.doneColumnId, resolvedAt: LONG_AGO })

    expect(status).toBe(200)
    const { resolution, resolvedAt } = await stored(open)
    expect(resolution).toBe('Done')
    expect(resolvedAt?.getTime()).toBeGreaterThanOrEqual(before - 1000)
  })

  it.each([
    ['another date', LONG_AGO],
    ['no date', null],
  ])('leaves a resolved ticket resolved when it was, given %s', async (_name, resolvedAt) => {
    const resolved = await fixture.ticket('resolved', 2, mallory, {
      columnId: fixture.doneColumnId,
      resolution: 'Done',
      resolvedAt: RESOLVED_BEFORE,
    })

    const alone = await patch(resolved, { resolvedAt })
    const withAnEdit = await patch(resolved, { title: 'renamed', resolvedAt })

    // Ignored, not refused: the web client sends the field with every edit
    expect(alone.status).toBe(200)
    expect(withAnEdit.status).toBe(200)
    expect(await stored(resolved)).toMatchObject({
      resolution: 'Done',
      resolvedAt: RESOLVED_BEFORE,
    })
  })

  it('keeps the date when only the kind of resolution changes', async () => {
    const resolved = await fixture.ticket('resolved', 2, mallory, {
      columnId: fixture.doneColumnId,
      resolution: 'Done',
      resolvedAt: RESOLVED_BEFORE,
    })

    const { status } = await patch(resolved, { resolution: "Won't Fix", resolvedAt: LONG_AGO })

    expect(status).toBe(200)
    expect(await stored(resolved)).toMatchObject({
      resolution: "Won't Fix",
      resolvedAt: RESOLVED_BEFORE,
    })
  })

  it('clears the date when the ticket is reopened, and sets it again when it is resolved again', async () => {
    const resolved = await fixture.ticket('resolved', 2, mallory, {
      columnId: fixture.doneColumnId,
      resolution: 'Done',
      resolvedAt: RESOLVED_BEFORE,
    })

    const reopened = await patch(resolved, { resolution: null, resolvedAt: LONG_AGO })
    expect(reopened.status).toBe(200)
    expect((await stored(resolved)).resolvedAt).toBeNull()

    // What undoing the reopening sends: the resolution and the date it had
    const before = Date.now()
    const undone = await patch(resolved, {
      resolution: 'Done',
      resolvedAt: RESOLVED_BEFORE.toISOString(),
    })
    expect(undone.status).toBe(200)
    expect((await stored(resolved)).resolvedAt?.getTime()).toBeGreaterThanOrEqual(before - 1000)
  })
})
