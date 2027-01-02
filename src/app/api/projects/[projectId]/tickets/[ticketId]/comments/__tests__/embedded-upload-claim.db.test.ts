/**
 * A file uploaded without a project becomes the project's when its uploader
 * saves it into one of the project's tickets (real handlers, real test
 * database; only the session is mocked).
 *
 * A tab that was open before uploads became private, and an MCP server from
 * before then, upload without naming a project. Such a file belongs to no
 * project and only its uploader can open it: the image shows for the person
 * who embedded it and is broken for everyone else. Saving the text that
 * embeds it (a comment here; a description through the same function) is the
 * uploader saying whose it is.
 *
 * Only the uploader's own files move, and only files that have no project:
 * pasting the URL of somebody else's file, or of another project's, changes
 * nothing.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { type FixtureUser, jsonRequest, memberProject } from '@/__tests__/utils/member-project'
import { db } from '@/lib/db'
import { canReadUpload, claimEmbeddedUploads } from '@/lib/upload-access'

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

import { POST as createTickets } from '../../../batch/route'
import { POST as createTicket } from '../../../route'
import { PATCH as updateTicket } from '../../route'
import { PATCH as updateComment } from '../[commentId]/route'
import { POST as createComment } from '../route'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const fixture = memberProject('emb-claim', 'EMBCL')
/** alice owns the project, bob is an Admin (may edit any comment), mallory a Member. */
const { alice, bob, mallory, key: KEY, projectId: PROJECT } = fixture
const OTHER_PROJECT = 'emb-claim-other'

/** Uploaded by mallory without a project */
const MINE = 'mine-1700000007001-aaaaaa.png'
const MINE_TOO = 'minetoo-1700000007002-bbbbbb.png'
/** Uploaded by alice without a project */
const ALICES = 'alices-1700000007003-cccccc.png'
/** A file of another project, uploaded by mallory */
const ELSEWHERE = 'elsewhere-1700000007004-dddddd.png'
/** A file from before uploads were recorded: nobody's */
const NOBODYS = 'nobodys-1700000007005-eeeeee.png'

const embed = (...names: string[]) => names.map((name) => `![x](/uploads/${name})`).join(' ')

let ticketId: string

beforeEach(async () => {
  await db.upload.deleteMany({
    where: { path: { in: [MINE, MINE_TOO, ALICES, ELSEWHERE, NOBODYS] } },
  })
  await db.project.deleteMany({ where: { id: OTHER_PROJECT } })
  await fixture.seed()
  await db.project.create({ data: { id: OTHER_PROJECT, name: 'Other', key: 'EMBOT' } })
  await db.upload.createMany({
    data: [
      { path: MINE, uploaderId: mallory.id, projectId: null },
      { path: MINE_TOO, uploaderId: mallory.id, projectId: null },
      { path: ALICES, uploaderId: alice.id, projectId: null },
      { path: ELSEWHERE, uploaderId: mallory.id, projectId: OTHER_PROJECT },
      { path: NOBODYS, uploaderId: null, projectId: null },
    ],
  })
  // mallory's own ticket: a Member may edit it
  ticketId = await fixture.ticket('with-comments', 1, mallory)
  session.user = mallory
})

afterAll(async () => {
  await db.upload.deleteMany({
    where: { path: { in: [MINE, MINE_TOO, ALICES, ELSEWHERE, NOBODYS] } },
  })
  await db.project.deleteMany({ where: { id: OTHER_PROJECT } })
  await fixture.cleanup()
})

const projectOf = async (path: string) =>
  (await db.upload.findUniqueOrThrow({ where: { path }, select: { projectId: true } })).projectId

const viewer = (user: FixtureUser) => ({ id: user.id, isSystemAdmin: false })

async function comment(content: string) {
  const response = await createComment(jsonRequest({ content }), {
    params: Promise.resolve({ projectId: KEY, ticketId }),
  })
  const body = await response.json()
  expect(response.status, JSON.stringify(body)).toBe(201)
  return body.id as string
}

async function edit(commentId: string, content: string) {
  const response = await updateComment(jsonRequest({ content }, 'PATCH'), {
    params: Promise.resolve({ projectId: KEY, ticketId, commentId }),
  })
  expect(response.status).toBe(200)
}

describe('a comment that embeds a file its author uploaded without a project', () => {
  it('gives the file to the project of the ticket, so teammates can open it', async () => {
    expect(await canReadUpload(viewer(alice), MINE)).toBe(false)

    await comment(`Look: ${embed(MINE)}`)

    expect(await projectOf(MINE)).toBe(PROJECT)
    expect(await canReadUpload(viewer(alice), MINE)).toBe(true)
    expect(await canReadUpload(viewer(mallory), MINE)).toBe(true)
    // Not mentioned: still only its uploader's
    expect(await projectOf(MINE_TOO)).toBeNull()
  })

  it('does so for a URL written with a base path or an origin in front', async () => {
    await comment(`![a](/punt/uploads/${MINE}) and https://punt.example/uploads/${MINE_TOO}`)

    expect(await projectOf(MINE)).toBe(PROJECT)
    expect(await projectOf(MINE_TOO)).toBe(PROJECT)
  })

  it('does so when the image is added by editing the comment', async () => {
    const commentId = await comment('No image yet')
    expect(await projectOf(MINE)).toBeNull()

    await edit(commentId, `Now with ${embed(MINE)}`)

    expect(await projectOf(MINE)).toBe(PROJECT)
  })
})

describe('a comment that embeds a file that is not its author’s to give', () => {
  it("leaves somebody else's file alone", async () => {
    await comment(embed(ALICES))

    expect(await projectOf(ALICES)).toBeNull()
    expect(await canReadUpload(viewer(mallory), ALICES)).toBe(false)
  })

  it("leaves another project's file where it is", async () => {
    await comment(embed(ELSEWHERE))

    expect(await projectOf(ELSEWHERE)).toBe(OTHER_PROJECT)
    expect(await canReadUpload(viewer(alice), ELSEWHERE)).toBe(false)
  })

  it('leaves a file with no known uploader alone', async () => {
    await comment(embed(NOBODYS))

    expect(await projectOf(NOBODYS)).toBeNull()
    expect(await canReadUpload(viewer(mallory), NOBODYS)).toBe(false)
  })

  it("does not move the author's file when somebody else saves the comment", async () => {
    // The comment exists already (from before files were claimed on save)
    const { id: commentId } = await db.comment.create({
      data: { content: embed(MINE), ticketId, authorId: mallory.id },
    })

    // An Admin may edit any comment; the file is not his
    session.user = bob
    await edit(commentId, `${embed(MINE)} (edited by a moderator)`)
    expect(await projectOf(MINE)).toBeNull()

    // Its uploader saving the comment does move it
    session.user = mallory
    await edit(commentId, `${embed(MINE)} (edited by the author)`)
    expect(await projectOf(MINE)).toBe(PROJECT)
  })
})

describe('a description that embeds such a file', () => {
  it('gives it to the project when the ticket is created', async () => {
    const response = await createTicket(
      jsonRequest({
        title: 'With an image',
        columnId: fixture.todoColumnId,
        description: `${embed(MINE)} ${embed(ALICES)}`,
      }),
      { params: Promise.resolve({ projectId: KEY }) },
    )
    expect(response.status).toBe(201)

    expect(await projectOf(MINE)).toBe(PROJECT)
    expect(await projectOf(ALICES)).toBeNull()
  })

  it('gives it to the project when the ticket is pasted (batch create)', async () => {
    const copy = (description?: string) => ({
      title: 'A copy',
      columnId: fixture.todoColumnId,
      description,
    })
    const response = await createTickets(
      jsonRequest({
        tickets: [copy(embed(MINE)), copy(), copy(embed(MINE_TOO, ALICES, ELSEWHERE, NOBODYS))],
      }),
      { params: Promise.resolve({ projectId: KEY }) },
    )
    expect(response.status).toBe(201)

    expect(await projectOf(MINE)).toBe(PROJECT)
    expect(await canReadUpload(viewer(alice), MINE)).toBe(true)
    expect(await projectOf(MINE_TOO)).toBe(PROJECT)
    // Not hers to give
    expect(await projectOf(ALICES)).toBeNull()
    expect(await projectOf(ELSEWHERE)).toBe(OTHER_PROJECT)
    expect(await projectOf(NOBODYS)).toBeNull()
  })

  it('gives it to the project when the description of a ticket is edited', async () => {
    const response = await updateTicket(
      jsonRequest({ description: `${embed(MINE)} ${embed(ALICES)}` }, 'PATCH'),
      { params: Promise.resolve({ projectId: KEY, ticketId }) },
    )
    expect(response.status).toBe(200)

    expect(await projectOf(MINE)).toBe(PROJECT)
    expect(await projectOf(ALICES)).toBeNull()
  })

  it('is claimed by the same function wherever a description is saved', async () => {
    // What the ticket update has to call with the description it saves
    const claimed = await claimEmbeddedUploads(
      db,
      `${embed(MINE, MINE_TOO)} ${embed(ALICES, ELSEWHERE, NOBODYS)}`,
      mallory.id,
      PROJECT,
    )

    expect(claimed).toBe(2)
    expect(await projectOf(MINE)).toBe(PROJECT)
    expect(await projectOf(MINE_TOO)).toBe(PROJECT)
    expect(await projectOf(ALICES)).toBeNull()
    expect(await projectOf(ELSEWHERE)).toBe(OTHER_PROJECT)
    expect(await projectOf(NOBODYS)).toBeNull()
  })

  it.each([null, undefined, '', 'No images here'])('does nothing for %j', async (text) => {
    expect(await claimEmbeddedUploads(db, text, mallory.id, PROJECT)).toBe(0)
    expect(await projectOf(MINE)).toBeNull()
  })
})
