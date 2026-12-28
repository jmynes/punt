/**
 * Integration tests for the canonical ticket URL (real test database, session
 * mocked): it must not tell a user whether a project or ticket exists unless
 * they can see that project.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

class NavigationSignal extends Error {
  constructor(
    public readonly kind: 'redirect' | 'notFound',
    public readonly url?: string,
  ) {
    super(kind)
  }
}

vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => {
    throw new NavigationSignal('redirect', url)
  }),
  notFound: vi.fn(() => {
    throw new NavigationSignal('notFound')
  }),
}))

type Viewer = { id: string; isSystemAdmin: boolean; isActive: boolean }
const session = vi.hoisted(() => ({ user: null as Viewer | null }))

vi.mock('@/lib/auth-helpers', () => ({
  getCurrentUser: vi.fn(async () => session.user),
}))

import TicketPage from '../page'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const PROJECT = { id: 'ticket-url-project', key: 'TKURL' }
const MEMBER: Viewer = { id: 'ticket-url-member', isSystemAdmin: false, isActive: true }
const OUTSIDER: Viewer = { id: 'ticket-url-outsider', isSystemAdmin: false, isActive: true }
const ADMIN: Viewer = { id: 'ticket-url-admin', isSystemAdmin: true, isActive: true }

/** What the page did for `viewer`: where it redirected to, or 'notFound'. */
async function visit(viewer: Viewer | null, projectKey: string, ticketKey: string) {
  session.user = viewer
  try {
    await TicketPage({ params: Promise.resolve({ projectId: projectKey, ticketKey }) })
  } catch (error) {
    if (error instanceof NavigationSignal) return error.url ?? error.kind
    throw error
  }
  return 'rendered'
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT.id } })
  await db.user.deleteMany({ where: { id: { in: [MEMBER.id, OUTSIDER.id, ADMIN.id] } } })
}

beforeAll(async () => {
  await cleanup()
  await db.user.createMany({
    data: [
      { id: MEMBER.id, username: 'ticket-url-member', name: 'Member' },
      { id: OUTSIDER.id, username: 'ticket-url-outsider', name: 'Outsider' },
      { id: ADMIN.id, username: 'ticket-url-admin', name: 'Admin', isSystemAdmin: true },
    ],
  })
  await db.project.create({ data: { id: PROJECT.id, key: PROJECT.key, name: 'Ticket URL' } })
  await db.role.create({ data: { id: 'ticket-url-role', name: 'Member', projectId: PROJECT.id } })
  await db.projectMember.create({
    data: { userId: MEMBER.id, projectId: PROJECT.id, roleId: 'ticket-url-role' },
  })
  await db.column.create({
    data: { id: 'ticket-url-col', name: 'To Do', order: 0, projectId: PROJECT.id },
  })
  await db.ticket.create({
    data: { number: 1, order: 0, title: 'One', projectId: PROJECT.id, columnId: 'ticket-url-col' },
  })
})

afterAll(cleanup)

describe('canonical ticket URL /projects/[key]/[ticketKey]', () => {
  const backlog = `/projects/${PROJECT.key}/backlog?ticket=${PROJECT.key}-1`

  it('redirects a member to the ticket', async () => {
    expect(await visit(MEMBER, PROJECT.key, `${PROJECT.key}-1`)).toBe(backlog)
    expect(await visit(MEMBER, PROJECT.key.toLowerCase(), `${PROJECT.key.toLowerCase()}-1`)).toBe(
      backlog,
    )
  })

  it('redirects a system admin to the ticket', async () => {
    expect(await visit(ADMIN, PROJECT.key, `${PROJECT.key}-1`)).toBe(backlog)
  })

  it('answers a member with not-found for a ticket that does not exist', async () => {
    expect(await visit(MEMBER, PROJECT.key, `${PROJECT.key}-999`)).toBe('notFound')
  })

  it('answers a non-member the same for an existing and a missing ticket', async () => {
    expect(await visit(OUTSIDER, PROJECT.key, `${PROJECT.key}-1`)).toBe('notFound')
    expect(await visit(OUTSIDER, PROJECT.key, `${PROJECT.key}-999`)).toBe('notFound')
    expect(await visit(OUTSIDER, 'NOSUCH', 'NOSUCH-1')).toBe('notFound')
  })

  it('answers not-found without a session', async () => {
    expect(await visit(null, PROJECT.key, `${PROJECT.key}-1`)).toBe('notFound')
  })
})
