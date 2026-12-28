/**
 * Prisma reports two different things with the same code, P2025:
 *
 * - the row the write is for no longer exists (deleted between a route's
 *   check and its write): "not found", 404;
 * - a row the write refers to no longer exists (a label, user or sprint
 *   picked for a ticket, deleted in between): the row being written is still
 *   there, and the request names something that is gone: 400.
 *
 * A write that names the other row by its id (`assigneeId: '...'` instead of
 * `assignee: { connect }`) fails differently when that row is gone: the
 * database refuses the foreign key and Prisma reports P2003. That is the same
 * 400. The same code is also what a delete of a row that others still point
 * at fails with, which is not a missing row and stays a 500.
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
  const error = await failureOf(write)
  expect((error as { code?: string }).code).toBe('P2025')
  const response = handleApiError(error, 'update ticket')
  return { status: response.status, body: await response.json() }
}

/** What `write` fails with. */
async function failureOf(write: () => Promise<unknown>): Promise<unknown> {
  const error = await write().then(
    () => null,
    (caught: unknown) => caught,
  )
  expect(error, 'the write was expected to fail').not.toBeNull()
  return error
}

/** The same for a write the database refuses on a foreign key (P2003). */
async function foreignKeyAnswerFor(write: () => Promise<unknown>) {
  const error = await failureOf(write)
  expect((error as { code?: string }).code).toBe('P2003')
  const response = handleApiError(error, 'update ticket')
  return { status: response.status, body: await response.json() }
}

const notFound = { status: 404, body: { error: 'Not found: this item no longer exists' } }

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })

describe('handleApiError and writes that refer to a row that is gone (P2025, P2003)', () => {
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

  describe('a row named by its id is gone (P2003): 400, naming what is missing', () => {
    it.each([
      ['assignee', { assigneeId: GONE }, 'The selected assignee no longer exists'],
      ['reporter', { creatorId: GONE }, 'The selected reporter no longer exists'],
      ['sprint', { sprintId: GONE }, 'The selected sprint no longer exists'],
      ['parent', { parentId: GONE }, 'The selected parent ticket no longer exists'],
      ['column', { columnId: GONE }, 'The selected column no longer exists'],
    ])('a ticket updated with the id of a deleted %s', async (_name, data, error) => {
      const answer = await foreignKeyAnswerFor(() =>
        db.ticket.update({ where: { id: TICKET }, data }),
      )

      expect(answer).toEqual({ status: 400, body: { error } })
    })

    it('a ticket created with the id of a deleted assignee', async () => {
      const answer = await foreignKeyAnswerFor(() =>
        db.ticket.create({
          data: {
            number: 3,
            title: 'Three',
            order: 2,
            projectId: PROJECT,
            columnId: COLUMN,
            assigneeId: GONE,
          },
        }),
      )

      expect(answer).toEqual({
        status: 400,
        body: { error: 'The selected assignee no longer exists' },
      })
      expect(await db.ticket.count({ where: { projectId: PROJECT } })).toBe(1)
    })

    it('a watcher who was deleted', async () => {
      const answer = await foreignKeyAnswerFor(() =>
        db.ticketWatcher.createMany({ data: [{ ticketId: TICKET, userId: GONE }] }),
      )

      expect(answer).toEqual({
        status: 400,
        body: { error: 'The selected watcher no longer exists' },
      })
    })

    it('inside a transaction, as the ticket update writes', async () => {
      const answer = await foreignKeyAnswerFor(() =>
        db.$transaction((tx) =>
          tx.ticket.update({ where: { id: TICKET }, data: { sprintId: GONE } }),
        ),
      )

      expect(answer.status).toBe(400)
    })
  })

  describe('a row that others still point at cannot be deleted (P2003 too): not a missing row', () => {
    it('a column that still has tickets stays a server error', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const answer = await foreignKeyAnswerFor(() => db.column.delete({ where: { id: COLUMN } }))

      expect(answer).toEqual({ status: 500, body: { error: 'Internal server error' } })
      expect(await db.column.count({ where: { id: COLUMN } })).toBe(1)
    })
  })
})
