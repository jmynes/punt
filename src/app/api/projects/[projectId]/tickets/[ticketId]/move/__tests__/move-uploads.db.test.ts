/**
 * A ticket's files go with it when it moves to another project (real
 * handlers and test database; only the session is mocked, and the uploads
 * directory is a sandbox).
 *
 * A file belongs to one project, the one in its Upload row, and only that
 * project's members can read it. Moving the ticket moves the files attached
 * to it and embedded in its description and comments, so the people who can
 * now see the ticket can see its files, and the people who no longer can,
 * cannot.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { ALL_PERMISSIONS } from '@/lib/permissions'

const caller = vi.hoisted(() => ({ sessionUserId: null as string | null }))

vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => (caller.sessionUserId ? { user: { id: caller.sessionUserId } } : null)),
}))

import { GET as serve } from '@/app/api/uploads/[...path]/route'
import { POST } from '../route'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const A = { id: 'mvup-a', key: 'MVUPA', column: 'mvup-a-col' }
const B = { id: 'mvup-b', key: 'MVUPB', column: 'mvup-b-col' }
const C = { id: 'mvup-c', key: 'MVUPC', column: 'mvup-c-col' }

/** In A and B, and moves the ticket. */
const MOVER = 'mvup-mover'
const ONLY_A = 'mvup-only-a'
const ONLY_B = 'mvup-only-b'
const USERS = [MOVER, ONLY_A, ONLY_B]

const TICKET = 'mvup-ticket'
const STAYS = 'mvup-ticket-stays'

const ATTACHED = 'attached-1700000001001-aaaaaa.pdf'
const IN_DESCRIPTION = 'described-1700000001002-bbbbbb.png'
const IN_COMMENT = 'commented-1700000001003-cccccc.png'
const OF_OTHER_TICKET = 'other-1700000001004-dddddd.png'
const OF_PROJECT_C = 'foreign-1700000001005-eeeeee.png'
const FILES = [ATTACHED, IN_DESCRIPTION, IN_COMMENT, OF_OTHER_TICKET, OF_PROJECT_C]

let projectDir: string

async function cleanup() {
  await db.upload.deleteMany({ where: { path: { in: FILES } } })
  await db.project.deleteMany({ where: { id: { in: [A.id, B.id, C.id] } } })
  await db.user.deleteMany({ where: { id: { in: USERS } } })
}

beforeEach(async () => {
  await cleanup()
  await db.user.createMany({
    data: USERS.map((id) => ({ id, username: id, name: id, passwordHash: 'x' })),
  })
  for (const [project, members] of [
    [A, [MOVER, ONLY_A]],
    [B, [MOVER, ONLY_B]],
    [C, []],
  ] as const) {
    await db.project.create({ data: { id: project.id, name: project.key, key: project.key } })
    await db.column.create({
      data: { id: project.column, name: 'To Do', order: 0, projectId: project.id },
    })
    const role = await db.role.create({
      data: {
        name: 'Owner',
        projectId: project.id,
        position: 0,
        permissions: [...ALL_PERMISSIONS],
      },
    })
    await db.projectMember.createMany({
      data: members.map((userId) => ({ userId, projectId: project.id, roleId: role.id })),
    })
  }
  await db.ticket.create({
    data: {
      id: TICKET,
      number: 1,
      title: 'Moves',
      order: 0,
      projectId: A.id,
      columnId: A.column,
      creatorId: MOVER,
      description: `Look:\n\n![shot](/uploads/${IN_DESCRIPTION})\n\nand ![theirs](/uploads/${OF_PROJECT_C})`,
      attachments: {
        create: {
          filename: 'spec.pdf',
          mimeType: 'application/pdf',
          size: 1,
          url: `/uploads/${ATTACHED}`,
        },
      },
      comments: { create: { authorId: MOVER, content: `![c](/uploads/${IN_COMMENT})` } },
    },
  })
  await db.ticket.create({
    data: {
      id: STAYS,
      number: 2,
      title: 'Stays',
      order: 1,
      projectId: A.id,
      columnId: A.column,
      creatorId: MOVER,
      description: `![mine](/uploads/${OF_OTHER_TICKET})`,
    },
  })
  await db.upload.createMany({
    data: [
      { path: ATTACHED, uploaderId: MOVER, projectId: A.id },
      { path: IN_DESCRIPTION, uploaderId: MOVER, projectId: A.id },
      { path: IN_COMMENT, uploaderId: MOVER, projectId: A.id },
      { path: OF_OTHER_TICKET, uploaderId: MOVER, projectId: A.id },
      { path: OF_PROJECT_C, uploaderId: null, projectId: C.id },
    ],
  })

  projectDir = await mkdtemp(join(tmpdir(), 'punt-move-uploads-'))
  await mkdir(join(projectDir, 'public', 'uploads'), { recursive: true })
  for (const name of FILES) await writeFile(join(projectDir, 'public', 'uploads', name), name)
  vi.spyOn(process, 'cwd').mockReturnValue(projectDir)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(projectDir, { recursive: true, force: true })
})

afterAll(cleanup)

async function move(target: string) {
  caller.sessionUserId = MOVER
  const response = await POST(
    new Request(`http://localhost/api/projects/${A.key}/tickets/${TICKET}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetProjectId: target }),
    }),
    { params: Promise.resolve({ projectId: A.key, ticketId: TICKET }) },
  )
  return response.status
}

async function read(userId: string, name: string) {
  caller.sessionUserId = userId
  return (
    await serve(new Request(`http://localhost/uploads/${name}`), {
      params: Promise.resolve({ path: [name] }),
    })
  ).status
}

const projectOf = async (path: string) =>
  (await db.upload.findUniqueOrThrow({ where: { path } })).projectId

describe('moving a ticket to another project', () => {
  it.each([
    ['its attachment', ATTACHED],
    ['the image in its description', IN_DESCRIPTION],
    ['the image in a comment', IN_COMMENT],
  ])('takes %s along', async (_name, file) => {
    expect(await read(ONLY_A, file)).toBe(200)
    expect(await read(ONLY_B, file)).toBe(404)

    expect(await move(B.key)).toBe(200)

    expect(await projectOf(file)).toBe(B.id)
    expect(await read(ONLY_B, file)).toBe(200)
    expect(await read(MOVER, file)).toBe(200)
    // Members of the project it left cannot see the ticket any more, or its files
    expect(await read(ONLY_A, file)).toBe(404)
  })

  it('leaves the files of tickets that stay behind', async () => {
    expect(await move(B.key)).toBe(200)

    expect(await projectOf(OF_OTHER_TICKET)).toBe(A.id)
    expect(await read(ONLY_A, OF_OTHER_TICKET)).toBe(200)
    expect(await read(ONLY_B, OF_OTHER_TICKET)).toBe(404)
  })

  it('does not take a file of a third project that the ticket merely links to', async () => {
    expect(await move(B.key)).toBe(200)

    expect(await projectOf(OF_PROJECT_C)).toBe(C.id)
    expect(await read(ONLY_B, OF_PROJECT_C)).toBe(404)
    expect(await read(MOVER, OF_PROJECT_C)).toBe(404)
  })

  it('moves no file when the move itself is refused', async () => {
    // ONLY_A is not a member of B
    caller.sessionUserId = ONLY_A
    const response = await POST(
      new Request(`http://localhost/api/projects/${A.key}/tickets/${TICKET}/move`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetProjectId: B.key }),
      }),
      { params: Promise.resolve({ projectId: A.key, ticketId: TICKET }) },
    )

    expect(response.status).toBe(403)
    expect(await projectOf(ATTACHED)).toBe(A.id)
    expect(await projectOf(IN_DESCRIPTION)).toBe(A.id)
  })
})

describe('a file referenced from a project it does not belong to', () => {
  it('is not served there: pasting its URL into a ticket grants nothing', async () => {
    // ONLY_B knows the URL of a file of A and embeds it in a ticket of B
    await db.ticket.create({
      data: {
        id: 'mvup-ticket-b',
        number: 1,
        title: 'Borrowed',
        order: 0,
        projectId: B.id,
        columnId: B.column,
        creatorId: ONLY_B,
        description: `![borrowed](/uploads/${OF_OTHER_TICKET})`,
        comments: { create: { authorId: ONLY_B, content: `/uploads/${OF_OTHER_TICKET}` } },
      },
    })

    expect(await read(ONLY_B, OF_OTHER_TICKET)).toBe(404)
    expect(await read(ONLY_A, OF_OTHER_TICKET)).toBe(200)
  })

  it('is not served there through an attachment row either', async () => {
    await db.ticket.create({
      data: {
        id: 'mvup-ticket-b',
        number: 1,
        title: 'Borrowed',
        order: 0,
        projectId: B.id,
        columnId: B.column,
        creatorId: ONLY_B,
        attachments: {
          create: {
            filename: 'x.png',
            mimeType: 'image/png',
            size: 1,
            url: `/uploads/${OF_OTHER_TICKET}`,
            uploaderId: ONLY_B,
          },
        },
      },
    })

    expect(await read(ONLY_B, OF_OTHER_TICKET)).toBe(404)
    expect(await projectOf(OF_OTHER_TICKET)).toBe(A.id)
  })
})
