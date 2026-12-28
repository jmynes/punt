/**
 * A project with the three default roles and one user in each, for database
 * tests that send requests as an ordinary member:
 *
 * - `alice` owns the project (every permission),
 * - `bob` is an Admin (`tickets.manage_any`, `attachments.manage_any`, ...),
 * - `mallory` is a Member with the default permissions: she may create tickets
 *   and manage her own, nothing else.
 *
 * Everything is created under ids that start with the given prefix, so files
 * that run one after the other in the shared test database stay apart.
 */

import type { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import { ROLE_PRESETS } from '@/lib/permissions/presets'

export interface FixtureUser {
  id: string
  username: string
  name: string
  isSystemAdmin: boolean
}

export function memberProject(prefix: string, key: string) {
  const user = (name: string): FixtureUser => ({
    id: `${prefix}-${name}`,
    username: `${prefix}-${name}`,
    name: name[0].toUpperCase() + name.slice(1),
    isSystemAdmin: false,
  })
  const alice = user('alice')
  const bob = user('bob')
  const mallory = user('mallory')
  const users = [alice, bob, mallory]

  const projectId = `${prefix}-project`
  const todoColumnId = `${prefix}-col-todo`
  const doneColumnId = `${prefix}-col-done`

  async function cleanup() {
    await db.project.deleteMany({ where: { id: projectId } })
    await db.user.deleteMany({ where: { id: { in: users.map((u) => u.id) } } })
  }

  async function seed() {
    await cleanup()
    await db.user.createMany({
      data: users.map((u) => ({ id: u.id, username: u.username, name: u.name, passwordHash: 'x' })),
    })
    await db.project.create({ data: { id: projectId, name: key, key, nextTicketNumber: 100 } })
    await db.role.createMany({
      data: (['Owner', 'Admin', 'Member'] as const).map((name, position) => ({
        id: `${prefix}-role-${name.toLowerCase()}`,
        name,
        projectId,
        position,
        isDefault: true,
        permissions: ROLE_PRESETS[name],
      })),
    })
    await db.projectMember.createMany({
      data: [
        { userId: alice.id, projectId, roleId: `${prefix}-role-owner` },
        { userId: bob.id, projectId, roleId: `${prefix}-role-admin` },
        { userId: mallory.id, projectId, roleId: `${prefix}-role-member` },
      ],
    })
    await db.column.createMany({
      data: [
        { id: todoColumnId, name: 'To Do', order: 0, projectId },
        { id: doneColumnId, name: 'Done', order: 1, projectId },
      ],
    })
  }

  /** Create a ticket straight in the database; returns its id. */
  async function ticket(
    name: string,
    number: number,
    creator: FixtureUser,
    extra: Partial<Prisma.TicketUncheckedCreateInput> = {},
  ): Promise<string> {
    const id = `${prefix}-ticket-${name}`
    await db.ticket.create({
      data: {
        id,
        number,
        title: name,
        order: number,
        projectId,
        columnId: todoColumnId,
        creatorId: creator.id,
        ...extra,
      },
    })
    return id
  }

  return {
    alice,
    bob,
    mallory,
    users,
    projectId,
    key,
    todoColumnId,
    doneColumnId,
    seed,
    cleanup,
    ticket,
  }
}

/** A JSON request as the route handlers receive it. */
export function jsonRequest(
  body: unknown,
  method = 'POST',
  headers: Record<string, string> = {},
): Request {
  return new Request('http://localhost/api', {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}
