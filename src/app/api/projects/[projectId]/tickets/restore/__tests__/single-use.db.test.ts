/**
 * An undo token works once (real test database, real permission checks, only
 * the session is mocked).
 *
 * A token stays valid for a day. If it could be redeemed again in that time, a
 * ticket that was restored, changed and deleted a second time could be rolled
 * back to how it was at its first deletion. So the restore records the token
 * as used in the transaction that restores, and a used token is never acted
 * on again:
 *
 * - while the ticket it restored is still there, the answer is the ticket as
 *   it is now and `alreadyRestored` (a request repeated after a timeout),
 * - once the ticket is gone again, the token is refused (410).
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

import { PATCH, DELETE as TICKET_DELETE } from '../../[ticketId]/route'
import { POST as RESTORE } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const fixture = memberProject('undo-once', 'UNDON')
const { alice, mallory, key: KEY } = fixture

async function deleteTicket(ticketId: string): Promise<string> {
  const response = await TICKET_DELETE(jsonRequest(undefined, 'DELETE'), {
    params: Promise.resolve({ projectId: KEY, ticketId }),
  })
  const body = await response.json()
  expect(response.status, JSON.stringify(body)).toBe(200)
  return body.undoToken
}

async function restore(undoTokens: string[]) {
  const response = await RESTORE(jsonRequest({ undoTokens }), {
    params: Promise.resolve({ projectId: KEY }),
  })
  return { status: response.status, body: await response.json() }
}

async function patch(ticketId: string, body: unknown) {
  const response = await PATCH(jsonRequest(body, 'PATCH'), {
    params: Promise.resolve({ projectId: KEY, ticketId }),
  })
  return { status: response.status, body: await response.json() }
}

/** The undo of a title change: the PATCH that puts the title back, with the change's token. */
const takeBack = (ticketId: string, title: string, undoToken: string) =>
  patch(ticketId, { title, activityUndoTokens: [undoToken] })

/** The title changes in a ticket's history, oldest first. */
const titleHistory = async (ticketId: string) =>
  (
    await db.ticketActivity.findMany({
      where: { ticketId, field: 'title' },
      orderBy: { createdAt: 'asc' },
      select: { oldValue: true, newValue: true },
    })
  ).map((entry) => `${entry.oldValue} > ${entry.newValue}`)

const titleOf = async (ticketId: string) =>
  (await db.ticket.findUnique({ where: { id: ticketId }, select: { title: true } }))?.title ?? null

/** Everything that would show a ticket was written again. */
async function fingerprint(ticketId: string) {
  const ticket = await db.ticket.findUniqueOrThrow({ where: { id: ticketId } })
  return {
    ticket,
    comments: await db.comment.findMany({ where: { ticketId }, orderBy: { id: 'asc' } }),
    activities: await db.ticketActivity.findMany({ where: { ticketId }, orderBy: { id: 'asc' } }),
  }
}

let mine: string

beforeEach(async () => {
  await fixture.seed()
  mine = await fixture.ticket('mine', 1, mallory, { title: 'first draft' })
  await db.comment.create({
    data: { id: 'undo-once-comment', content: 'looks fine', ticketId: mine, authorId: alice.id },
  })
  session.user = mallory
})

afterAll(async () => {
  await fixture.cleanup()
})

describe('a ticket undo token is redeemed once', () => {
  it('refuses the token of the first deletion after the ticket was restored and deleted again', async () => {
    const first = await deleteTicket(mine)
    expect((await restore([first])).status).toBe(200)
    expect((await patch(mine, { title: 'final wording' })).status).toBe(200)
    const second = await deleteTicket(mine)

    // The forged step: the older token, replayed inside its 24 hours
    const replayed = await restore([first])

    expect(replayed.status).toBe(410)
    expect(replayed.body.error).toBe('This undo has already been used')
    expect(await titleOf(mine)).toBeNull()

    // The deletion that did happen can still be undone, and brings back what it deleted
    const undone = await restore([second])
    expect(undone.status).toBe(200)
    expect(await titleOf(mine)).toBe('final wording')
  })

  it('answers a repeated restore with the ticket as it is, and writes nothing', async () => {
    const token = await deleteTicket(mine)
    const restored = await restore([token])
    expect(restored.status).toBe(200)
    expect(restored.body.alreadyRestored).toEqual([])
    await patch(mine, { title: 'edited since' })
    const before = await fingerprint(mine)

    // The same request again, as after a timeout the browser gave up on
    const again = await restore([token])

    expect(again.status).toBe(200)
    expect(again.body.alreadyRestored).toEqual([mine])
    expect(again.body.tickets.map((t: { id: string }) => t.id)).toEqual([mine])
    expect(again.body.tickets[0].title).toBe('edited since')
    expect(await fingerprint(mine)).toEqual(before)
  })

  it('restores once when the same token arrives twice at the same moment', async () => {
    const token = await deleteTicket(mine)

    const answers = await Promise.all([restore([token]), restore([token])])

    expect(answers.map((a) => a.status)).toEqual([200, 200])
    // Exactly one of the two did the restore; the other found it done
    expect(answers.map((a) => a.body.alreadyRestored.length).sort()).toEqual([0, 1])
    expect(await db.ticket.count({ where: { id: mine } })).toBe(1)
    expect(await db.comment.count({ where: { ticketId: mine } })).toBe(1)
  })

  it('restores the rest of a request when one of its tickets is already back', async () => {
    const other = await fixture.ticket('other', 2, mallory)
    const mineToken = await deleteTicket(mine)
    const otherToken = await deleteTicket(other)
    expect((await restore([mineToken])).status).toBe(200)

    const both = await restore([otherToken, mineToken])

    expect(both.status).toBe(200)
    expect(both.body.tickets.map((t: { id: string }) => t.id)).toEqual([other, mine])
    expect(both.body.alreadyRestored).toEqual([mine])
    expect(await titleOf(other)).toBe('other')
  })

  it('restores nothing of a request that replays a used token for a ticket that is gone again', async () => {
    const other = await fixture.ticket('other', 2, mallory)
    const first = await deleteTicket(mine)
    await restore([first])
    await deleteTicket(mine)
    const otherToken = await deleteTicket(other)

    const mixed = await restore([otherToken, first])

    expect(mixed.status).toBe(410)
    expect(await titleOf(other)).toBeNull()
    expect(await titleOf(mine)).toBeNull()
    // The token that was not the problem is not spent by the refusal
    expect((await restore([otherToken])).status).toBe(200)
  })

  it('does not spend a token on a restore that fails: a real conflict stays 409 and can be retried', async () => {
    const token = await deleteTicket(mine)
    const squatter = await fixture.ticket('squatter', 1, alice)

    const conflict = await restore([token])
    expect(conflict.status).toBe(409)
    expect(conflict.body.error).toBe(
      'UNDON-1 cannot be restored: its number is in use by another ticket',
    )

    await db.ticket.delete({ where: { id: squatter } })
    expect((await restore([token])).status).toBe(200)
    expect(await titleOf(mine)).toBe('first draft')
  })
})

describe('an activity undo token is redeemed once', () => {
  it('takes the entries back with the request that reverts; sent again it changes nothing', async () => {
    const { body } = await patch(mine, { title: 'second draft' })
    const token: string = body._activity.undoToken
    expect(token).toEqual(expect.any(String))
    expect(await titleHistory(mine)).toEqual(['first draft > second draft'])

    const first = await takeBack(mine, 'first draft', token)
    expect(first.status).toBe(200)
    expect(await titleHistory(mine)).toEqual([])

    const again = await takeBack(mine, 'first draft', token)
    expect(again.status).toBe(200)
    expect(await titleHistory(mine)).toEqual([])
    expect(await titleOf(mine)).toBe('first draft')
  })

  it('a used token takes nothing back from the same change made again', async () => {
    const { body } = await patch(mine, { title: 'second draft' })
    const token: string = body._activity.undoToken
    await takeBack(mine, 'first draft', token)
    // The same change again: it has entries, and a token, of its own
    await patch(mine, { title: 'second draft' })

    const replayed = await takeBack(mine, 'first draft', token)

    // An ordinary change: the entry stays and the reversal is written
    expect(replayed.status).toBe(200)
    expect(await titleHistory(mine)).toEqual([
      'first draft > second draft',
      'second draft > first draft',
    ])
  })

  it('takes the entries back once when the same undo arrives twice at the same moment', async () => {
    const { body } = await patch(mine, { title: 'second draft' })
    const token: string = body._activity.undoToken

    const answers = await Promise.all([
      takeBack(mine, 'first draft', token),
      takeBack(mine, 'first draft', token),
    ])

    expect(answers.map((a) => a.status)).toEqual([200, 200])
    // One took the entry back; the other found nothing to change and wrote nothing
    expect(await titleHistory(mine)).toEqual([])
    expect(await titleOf(mine)).toBe('first draft')
  })
})
