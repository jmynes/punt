/**
 * "Wipe entire database" leaves one thing behind: the new administrator
 * (real wipe handler and test database; the session and the password
 * confirmation are stand-ins).
 *
 * The route names the tables it empties. Rows of a table it did not name
 * went only when a cascade took them, and the records of uploaded files
 * (`Upload`: its user and project are set to null, not cascaded) stayed.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const ADMIN = 'wipe-admin'

vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => ({ user: { id: ADMIN } })) }))
// The password confirmation is not what is tested here
vi.mock('@/lib/reauth', () => ({ requireReauth: vi.fn(async () => null) }))

import { POST as wipeDatabase } from '../wipe/route'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

/** Every model of the schema, as the Prisma client names its delegate. */
const delegates = [
  ...readFileSync(join(process.cwd(), 'prisma', 'schema.prisma'), 'utf8').matchAll(
    /^model (\w+) \{/gm,
  ),
].map((match) => match[1][0].toLowerCase() + match[1].slice(1))

type Countable = { count: () => Promise<number>; deleteMany: () => Promise<unknown> }
const table = (delegate: string) => (db as unknown as Record<string, Countable>)[delegate]

async function rowCounts() {
  const counts: Record<string, number> = {}
  for (const delegate of delegates) counts[delegate] = await table(delegate).count()
  return counts
}

async function cleanUp() {
  await db.chatSession.deleteMany()
  await db.upload.deleteMany()
  await db.ticket.deleteMany()
  await db.agent.deleteMany()
  await db.column.deleteMany()
  await db.project.deleteMany()
  await db.user.deleteMany()
  await db.deletedUser.deleteMany()
  await db.rateLimit.deleteMany()
  await db.systemSettings.deleteMany()
}

beforeEach(async () => {
  await cleanUp()
  await db.user.create({
    data: { id: ADMIN, username: ADMIN, name: 'Admin', passwordHash: 'x', isSystemAdmin: true },
  })
  await db.agent.create({
    data: { id: 'wipe-agent', apiKeyHash: 'wipe-agent-key', ownerId: ADMIN },
  })
  await db.project.create({ data: { id: 'wipe-project', name: 'Wipe', key: 'WIPE' } })
  await db.column.create({
    data: { id: 'wipe-column', name: 'To Do', order: 0, projectId: 'wipe-project' },
  })
  await db.ticket.create({
    data: {
      id: 'wipe-ticket',
      number: 1,
      title: 'Ticket',
      order: 0,
      projectId: 'wipe-project',
      columnId: 'wipe-column',
      createdByAgentId: 'wipe-agent',
      activities: { create: { action: 'created', userId: ADMIN } },
    },
  })
  await db.upload.createMany({
    data: [
      { path: 'wipe-1700000008001-aaaaaa.png', uploaderId: ADMIN, projectId: 'wipe-project' },
      { path: 'wipe-1700000008002-bbbbbb.png', uploaderId: ADMIN, projectId: null },
    ],
  })
  await db.chatSession.create({
    data: {
      name: 'Chat',
      userId: ADMIN,
      projectId: 'wipe-project',
      messages: { create: { role: 'user', content: 'hello' } },
    },
  })
  await db.systemSettings.create({ data: { id: 'system-settings', appName: 'Before' } })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterAll(cleanUp)

describe('wiping the entire database', () => {
  it('leaves no row in any table but the new administrator', async () => {
    const before = await rowCounts()
    expect(before).toMatchObject({ upload: 2, chatSession: 1, chatMessage: 1, agent: 1 })

    const response = await wipeDatabase(
      new Request('http://localhost/api/admin/database/wipe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: 'not-checked-here',
          username: 'fresh-admin',
          password: 'A-fresh-Passw0rd',
          confirmText: 'WIPE ALL DATA',
        }),
      }),
    )

    expect(response.status).toBe(200)
    const after = await rowCounts()
    const left = Object.fromEntries(Object.entries(after).filter(([, count]) => count > 0))
    expect(left).toEqual({ user: 1 })
    expect((await db.user.findFirstOrThrow()).username).toBe('fresh-admin')
  })
})
