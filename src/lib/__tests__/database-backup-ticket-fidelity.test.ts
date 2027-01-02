/**
 * A ticket comes back from a backup as it was exported (real test database).
 *
 * The import writes tickets in two steps: the rows first, then what points at
 * a row that did not exist yet (the parent ticket, the agent that created the
 * ticket). The second step used to leave the agent out and to move
 * `updatedAt` of every ticket it touched to the time of the import.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { exportDatabase } from '@/lib/database-export'
import { importDatabase } from '@/lib/database-import'
import { db } from '@/lib/db'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const OWNER = 'tfid-owner'
const AGENT = 'tfid-agent'
const PROJECT = 'tfid-project'
const COLUMN = 'tfid-column'
const LABEL = 'tfid-label'

/** Long before any import of this test runs */
const LAST_EDITED = new Date('2026-03-04T05:06:07.890Z')

async function wipe() {
  await db.ticket.deleteMany()
  await db.agent.deleteMany()
  await db.label.deleteMany()
  await db.column.deleteMany()
  await db.project.deleteMany()
  await db.user.deleteMany()
  await db.systemSettings.deleteMany()
}

beforeEach(async () => {
  await wipe()
  await db.user.create({
    data: { id: OWNER, username: OWNER, name: 'Owner', passwordHash: 'x', isSystemAdmin: true },
  })
  await db.agent.create({
    data: { id: AGENT, name: 'Claude', apiKeyHash: 'tfid-key-hash', ownerId: OWNER },
  })
  await db.project.create({ data: { id: PROJECT, name: 'Fidelity', key: 'TFID' } })
  await db.column.create({ data: { id: COLUMN, name: 'To Do', order: 0, projectId: PROJECT } })
  await db.label.create({ data: { id: LABEL, name: 'tfid', color: '#000000', projectId: PROJECT } })

  const ticket = (id: string, number: number, extra: Record<string, unknown> = {}) => ({
    id,
    number,
    title: id,
    order: number - 1,
    projectId: PROJECT,
    columnId: COLUMN,
    creatorId: OWNER,
    createdAt: LAST_EDITED,
    updatedAt: LAST_EDITED,
    ...extra,
  })
  await db.ticket.create({ data: ticket('tfid-plain', 1) })
  await db.ticket.create({
    data: ticket('tfid-by-agent', 2, {
      createdByAgentId: AGENT,
      createdByAgentIdSnapshot: AGENT,
      createdByAgentName: 'Claude',
      createdByAgentOwnerName: 'Owner',
    }),
  })
  await db.ticket.create({ data: ticket('tfid-child', 3, { parentId: 'tfid-plain' }) })
  await db.ticket.create({
    data: ticket('tfid-labelled', 4, { labels: { connect: { id: LABEL } } }),
  })
  await db.ticket.create({
    data: ticket('tfid-all', 5, {
      parentId: 'tfid-by-agent',
      createdByAgentId: AGENT,
      createdByAgentIdSnapshot: AGENT,
      createdByAgentName: 'Claude',
      labels: { connect: { id: LABEL } },
    }),
  })
  // Creating with a label connected moves updatedAt; put the date back
  await db.$executeRaw`UPDATE "Ticket" SET "updatedAt" = ${LAST_EDITED} WHERE "projectId" = ${PROJECT}`
})

afterEach(wipe)

const storedTickets = () =>
  db.ticket.findMany({
    orderBy: { number: 'asc' },
    select: {
      id: true,
      parentId: true,
      createdByAgentId: true,
      createdByAgentIdSnapshot: true,
      createdByAgentName: true,
      updatedAt: true,
      createdAt: true,
      labels: { select: { id: true } },
    },
  })

describe('importing a backup', () => {
  it('keeps the agent that created a ticket', async () => {
    const before = await storedTickets()
    const data = await exportDatabase()

    expect((await importDatabase(data)).success).toBe(true)

    const after = await storedTickets()
    expect(after.map((t) => [t.id, t.createdByAgentId])).toEqual([
      ['tfid-plain', null],
      ['tfid-by-agent', AGENT],
      ['tfid-child', null],
      ['tfid-labelled', null],
      ['tfid-all', AGENT],
    ])
    expect(after).toEqual(before)
    // The link is a real one: the agent lists the tickets it created
    const agent = await db.agent.findUniqueOrThrow({
      where: { id: AGENT },
      select: { ticketsCreated: { select: { id: true }, orderBy: { number: 'asc' } } },
    })
    expect(agent.ticketsCreated.map((t) => t.id)).toEqual(['tfid-by-agent', 'tfid-all'])
  })

  it('leaves updatedAt of every ticket as it was exported', async () => {
    const data = await exportDatabase()

    await importDatabase(data)

    for (const ticket of await storedTickets()) {
      expect([ticket.id, ticket.updatedAt.toISOString()]).toEqual([
        ticket.id,
        LAST_EDITED.toISOString(),
      ])
    }
  })

  it('imports a ticket whose agent is not in the backup, without the link', async () => {
    const data = await exportDatabase()
    data.agents = []

    expect((await importDatabase(data)).success).toBe(true)

    const after = await storedTickets()
    expect(after.map((t) => t.createdByAgentId)).toEqual([null, null, null, null, null])
    // What the ticket shows about its creator does not depend on the agent row
    expect(after[1].createdByAgentIdSnapshot).toBe(AGENT)
    expect(after[1].createdByAgentName).toBe('Claude')
  })

  it('makes sure the indexes the schema cannot express exist afterwards', async () => {
    const data = await exportDatabase()
    await db.$executeRawUnsafe('DROP INDEX IF EXISTS "User_username_lower_idx"')
    await db.$executeRawUnsafe('DROP INDEX IF EXISTS "Sprint_projectId_number_key"')

    try {
      await importDatabase(data)

      const indexes = await db.$queryRaw<Array<{ indexname: string }>>`
        SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
      `
      const names = indexes.map((row) => row.indexname)
      expect(names).toContain('User_username_lower_idx')
      expect(names).toContain('User_email_lower_idx')
      expect(names).toContain('Sprint_projectId_number_key')
    } finally {
      // Whatever happened above, the other test files rely on these
      const { ensureCustomIndexes } = await import('@/lib/custom-indexes')
      await ensureCustomIndexes(db, { info: () => {}, warn: () => {} })
    }
  })
})
