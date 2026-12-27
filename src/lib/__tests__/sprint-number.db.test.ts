/**
 * Integration tests for sprint number allocation (real test database).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import {
  allocateSprintNumber,
  backfillSprintNumbers,
  peekNextSprintNumber,
} from '@/lib/sprint-number'

const PROJECT_ID = 'sprint-number-test-project'
const OTHER_PROJECT_ID = 'sprint-number-test-other'

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: [PROJECT_ID, OTHER_PROJECT_ID] } } })
}

/** Creates a sprint the way the app does: allocate a number, then insert. */
function createNumberedSprint(projectId: string, name: string) {
  return db.$transaction(async (tx) => {
    const number = await allocateSprintNumber(tx, projectId)
    return tx.sprint.create({ data: { name, number, projectId } })
  })
}

/** Inserts a sprint with no number, as rows looked before numbering existed. */
function createLegacySprint(projectId: string, name: string, createdAt: Date) {
  return db.sprint.create({ data: { name, projectId, createdAt } })
}

async function numbersByName(projectId: string) {
  const sprints = await db.sprint.findMany({ where: { projectId } })
  return Object.fromEntries(sprints.map((s) => [s.name, s.number]))
}

describe('sprint numbers', () => {
  beforeEach(async () => {
    await cleanup()
    await db.project.create({ data: { id: PROJECT_ID, name: 'Numbers', key: 'SNUM' } })
    await db.project.create({ data: { id: OTHER_PROJECT_ID, name: 'Other', key: 'SNUMB' } })
  })

  afterEach(cleanup)

  describe('allocateSprintNumber', () => {
    it('numbers the first sprints of a project 1, 2, 3', async () => {
      const a = await createNumberedSprint(PROJECT_ID, 'a')
      const b = await createNumberedSprint(PROJECT_ID, 'b')
      const c = await createNumberedSprint(PROJECT_ID, 'c')

      expect([a.number, b.number, c.number]).toEqual([1, 2, 3])
    })

    it('counts each project separately', async () => {
      await createNumberedSprint(PROJECT_ID, 'a')
      await createNumberedSprint(PROJECT_ID, 'b')

      const other = await createNumberedSprint(OTHER_PROJECT_ID, 'x')

      expect(other.number).toBe(1)
    })

    it('never reuses the number of a deleted sprint, even the latest one', async () => {
      await createNumberedSprint(PROJECT_ID, 'a')
      const b = await createNumberedSprint(PROJECT_ID, 'b')
      await db.sprint.delete({ where: { id: b.id } })

      const c = await createNumberedSprint(PROJECT_ID, 'c')

      expect(c.number).toBe(3)
    })

    it('gives distinct numbers to sprints created at the same time', async () => {
      const created = await Promise.all(
        ['a', 'b', 'c', 'd', 'e'].map((name) => createNumberedSprint(PROJECT_ID, name)),
      )

      const numbers = created.map((s) => s.number).sort()
      expect(numbers).toEqual([1, 2, 3, 4, 5])
    })

    it('numbers legacy sprints first, then continues after them', async () => {
      await createLegacySprint(PROJECT_ID, 'old-1', new Date('2026-01-01'))
      await createLegacySprint(PROJECT_ID, 'old-2', new Date('2026-02-01'))

      const fresh = await createNumberedSprint(PROJECT_ID, 'fresh')

      expect(await numbersByName(PROJECT_ID)).toEqual({ 'old-1': 1, 'old-2': 2, fresh: 3 })
      expect(fresh.number).toBe(3)
    })
  })

  describe('peekNextSprintNumber', () => {
    it('is 1 for a project with no sprints', async () => {
      expect(await peekNextSprintNumber(db, PROJECT_ID)).toBe(1)
    })

    it('matches the number the next created sprint actually gets', async () => {
      await createNumberedSprint(PROJECT_ID, 'a')
      const b = await createNumberedSprint(PROJECT_ID, 'b')
      await db.sprint.delete({ where: { id: b.id } })

      const peeked = await peekNextSprintNumber(db, PROJECT_ID)
      const created = await createNumberedSprint(PROJECT_ID, 'c')

      expect(peeked).toBe(3)
      expect(created.number).toBe(peeked)
    })

    it('accounts for legacy sprints that will be numbered first', async () => {
      await createLegacySprint(PROJECT_ID, 'old-1', new Date('2026-01-01'))
      await createLegacySprint(PROJECT_ID, 'old-2', new Date('2026-02-01'))

      const peeked = await peekNextSprintNumber(db, PROJECT_ID)
      const created = await createNumberedSprint(PROJECT_ID, 'fresh')

      expect(peeked).toBe(3)
      expect(created.number).toBe(peeked)
    })

    it('does not reserve the number', async () => {
      await peekNextSprintNumber(db, PROJECT_ID)
      await peekNextSprintNumber(db, PROJECT_ID)

      expect((await createNumberedSprint(PROJECT_ID, 'a')).number).toBe(1)
    })
  })

  describe('backfillSprintNumbers', () => {
    it('numbers legacy sprints in the order they were created', async () => {
      await createLegacySprint(PROJECT_ID, 'third', new Date('2026-03-01'))
      await createLegacySprint(PROJECT_ID, 'first', new Date('2026-01-01'))
      await createLegacySprint(PROJECT_ID, 'second', new Date('2026-02-01'))

      const count = await db.$transaction((tx) => backfillSprintNumbers(tx, PROJECT_ID))

      expect(count).toBe(3)
      expect(await numbersByName(PROJECT_ID)).toEqual({ first: 1, second: 2, third: 3 })
    })

    it('makes the next created sprint continue after the backfilled ones', async () => {
      await createLegacySprint(PROJECT_ID, 'old', new Date('2026-01-01'))
      await db.$transaction((tx) => backfillSprintNumbers(tx, PROJECT_ID))

      const next = await createNumberedSprint(PROJECT_ID, 'next')

      expect(next.number).toBe(2)
    })

    it('leaves already-numbered sprints alone and numbers the rest after them', async () => {
      await createNumberedSprint(PROJECT_ID, 'numbered-1')
      await createNumberedSprint(PROJECT_ID, 'numbered-2')
      await createLegacySprint(PROJECT_ID, 'legacy', new Date('2020-01-01'))

      await db.$transaction((tx) => backfillSprintNumbers(tx, PROJECT_ID))

      expect(await numbersByName(PROJECT_ID)).toEqual({
        'numbered-1': 1,
        'numbered-2': 2,
        legacy: 3,
      })
    })

    it('does not hand out a number that a deleted sprint once had', async () => {
      await createNumberedSprint(PROJECT_ID, 'a')
      const b = await createNumberedSprint(PROJECT_ID, 'b')
      await db.sprint.delete({ where: { id: b.id } })
      await createLegacySprint(PROJECT_ID, 'legacy', new Date('2020-01-01'))

      await db.$transaction((tx) => backfillSprintNumbers(tx, PROJECT_ID))

      expect(await numbersByName(PROJECT_ID)).toEqual({ a: 1, legacy: 3 })
    })

    it('does nothing and reports zero when every sprint has a number', async () => {
      await createNumberedSprint(PROJECT_ID, 'a')

      const count = await db.$transaction((tx) => backfillSprintNumbers(tx, PROJECT_ID))

      expect(count).toBe(0)
      expect(await numbersByName(PROJECT_ID)).toEqual({ a: 1 })
    })

    it('repairs a counter that has fallen behind the numbers in use', async () => {
      // e.g. sprints restored with numbers into a project whose counter was not
      await db.sprint.create({ data: { name: 'restored', number: 7, projectId: PROJECT_ID } })

      await db.$transaction((tx) => backfillSprintNumbers(tx, PROJECT_ID))
      const next = await createNumberedSprint(PROJECT_ID, 'next')

      expect(next.number).toBe(8)
    })

    it('does not touch other projects', async () => {
      await createLegacySprint(OTHER_PROJECT_ID, 'theirs', new Date('2026-01-01'))
      await createLegacySprint(PROJECT_ID, 'mine', new Date('2026-01-01'))

      await db.$transaction((tx) => backfillSprintNumbers(tx, PROJECT_ID))

      expect(await numbersByName(OTHER_PROJECT_ID)).toEqual({ theirs: null })
    })
  })
})
