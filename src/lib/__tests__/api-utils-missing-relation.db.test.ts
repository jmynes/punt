/**
 * Prisma reports two different things with the same code, P2025:
 *
 * - the row the write is for no longer exists (deleted between a route's
 *   check and its write): "not found", 404;
 * - a row the write refers to no longer exists (a label, user or sprint
 *   picked for a ticket, deleted in between): the row being written is still
 *   there, and the request names something that is gone: 400.
 *
 * `handleApiError` tells them apart by the error's metadata. These tests run
 * the real writes against the test database, so they also pin down that
 * metadata: if a Prisma upgrade changes it, they fail.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { handleApiError } from '@/lib/api-utils'
import { db } from '@/lib/db'

const PROJECT = 'missing-relation-project'
const COLUMN = 'missing-relation-column'
const TICKET = 'missing-relation-ticket'
const LABEL = 'missing-relation-label'
const GONE = 'missing-relation-gone'

async function cleanup() {
  await db.project.deleteMany({ where: { OR: [{ id: PROJECT }, { key: 'MISSREL' }] } })
}

/** The answer `handleApiError` gives for the error `write` fails with. */
async function answerFor(write: () => Promise<unknown>) {
  const error = await write().then(
    () => null,
    (caught: unknown) => caught,
  )
  expect(error, 'the write was expected to fail').not.toBeNull()
  expect((error as { code?: string }).code).toBe('P2025')
  const response = handleApiError(error, 'update ticket')
  return { status: response.status, body: await response.json() }
}

const notFound = { status: 404, body: { error: 'Not found: this item no longer exists' } }

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })

describe('handleApiError and the two meanings of P2025', () => {
  beforeAll(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await cleanup()
    await db.project.create({
      data: {
        id: PROJECT,
        name: 'Missing relation',
        key: 'MISSREL',
        columns: { create: [{ id: COLUMN, name: 'To Do', order: 0 }] },
        labels: { create: [{ id: LABEL, name: 'present', color: '#123456' }] },
        tickets: { create: [{ id: TICKET, number: 1, title: 'One', order: 0, columnId: COLUMN }] },
      },
    })
  })

  afterAll(cleanup)

  describe('a row the write refers to is gone: 400', () => {
    const selectedItemGone = {
      status: 400,
      body: { error: 'One of the selected items no longer exists' },
    }

    it('labels set on a ticket, one of them deleted', async () => {
      const answer = await answerFor(() =>
        db.ticket.update({
          where: { id: TICKET },
          data: { labels: { set: [{ id: LABEL }, { id: GONE }] } },
        }),
      )

      expect(answer).toEqual(selectedItemGone)
    })

    it('a label connected to a ticket', async () => {
      const answer = await answerFor(() =>
        db.ticket.update({ where: { id: TICKET }, data: { labels: { connect: [{ id: GONE }] } } }),
      )

      expect(answer).toEqual(selectedItemGone)
    })

    it('a ticket created with a deleted label', async () => {
      const answer = await answerFor(() =>
        db.ticket.create({
          data: {
            number: 2,
            title: 'Two',
            order: 1,
            projectId: PROJECT,
            columnId: COLUMN,
            labels: { connect: [{ id: GONE }] },
          },
        }),
      )

      expect(answer).toEqual(selectedItemGone)
      expect(await db.ticket.count({ where: { projectId: PROJECT } })).toBe(1)
    })

    it.each([
      ['assignee', { assignee: { connect: { id: GONE } } }, 'The selected user no longer exists'],
      ['sprint', { sprint: { connect: { id: GONE } } }, 'The selected sprint no longer exists'],
      ['parent', { parent: { connect: { id: GONE } } }, 'The selected ticket no longer exists'],
    ])('a deleted %s connected to a ticket: names what is missing', async (_name, data, error) => {
      const answer = await answerFor(() => db.ticket.update({ where: { id: TICKET }, data }))

      expect(answer).toEqual({ status: 400, body: { error } })
    })
  })

  describe('the row itself is gone: 404, as before', () => {
    it('an update', async () => {
      expect(
        await answerFor(() => db.ticket.update({ where: { id: GONE }, data: { title: 'x' } })),
      ).toEqual(notFound)
    })

    it('a delete', async () => {
      expect(await answerFor(() => db.ticket.delete({ where: { id: GONE } }))).toEqual(notFound)
    })

    it('a lookup that must find a row', async () => {
      expect(await answerFor(() => db.ticket.findUniqueOrThrow({ where: { id: GONE } }))).toEqual(
        notFound,
      )
    })

    it('an update that also connects a label which does exist', async () => {
      const answer = await answerFor(() =>
        db.ticket.update({ where: { id: GONE }, data: { labels: { connect: [{ id: LABEL }] } } }),
      )

      expect(answer).toEqual(notFound)
    })

    it('a nested update of a row that is gone', async () => {
      const answer = await answerFor(() =>
        db.project.update({
          where: { id: PROJECT },
          data: { columns: { update: { where: { id: GONE }, data: { name: 'x' } } } },
        }),
      )

      expect(answer).toEqual(notFound)
    })
  })
})
