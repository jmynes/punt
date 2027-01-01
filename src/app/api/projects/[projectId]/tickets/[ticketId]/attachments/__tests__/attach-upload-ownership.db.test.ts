/**
 * Whose files a ticket can take as attachments (real test database, real
 * handler and permission checks; only the session is mocked, and files are in
 * an in-memory storage).
 *
 * A stored file belongs to at most one project (its Upload row, see
 * src/lib/upload-access.ts). Attaching names the file only, so the name of
 * another project's file must get its holder nothing: not the file's size and
 * type in an attachment row, not whether it exists or is attached somewhere,
 * and not the one attachment the file can have.
 *
 * A file can be attached to a ticket of the project it belongs to, by any
 * member who may edit the ticket. A file without a project can be attached by the person who uploaded
 * it, and then belongs to the ticket's project. Everything else gets the
 * answer a name that matches no file gets.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type FixtureUser, jsonRequest, memberProject } from '@/__tests__/utils/member-project'
import { db } from '@/lib/db'
import { FilesystemStorage, InMemoryStorage } from '@/lib/file-storage'
import { ROLE_PRESETS } from '@/lib/permissions/presets'
import { getUploadRoot } from '@/lib/serve-upload'
import { getSystemSettings } from '@/lib/system-settings'
import { canReadUpload } from '@/lib/upload-access'
import { setFileStorage } from '@/lib/upload-storage'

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

import { POST as CREATE_TICKET } from '../../../route'
import { POST } from '../route'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

/** The project of alice (Owner), bob (Admin) and mallory (Member) */
const fixture = memberProject('att-own', 'ATTOW')
const { alice, bob, key: KEY, projectId: PROJECT } = fixture

/** Another project, of which eve is the Owner and nobody above is a member */
const OTHER_PROJECT = 'att-own-other'
const OTHER_KEY = 'ATTOX'
const eve: FixtureUser = {
  id: 'att-own-eve',
  username: 'att-own-eve',
  name: 'Eve',
  isSystemAdmin: false,
}
/** A system admin, member of neither project */
const root: FixtureUser = {
  id: 'att-own-root',
  username: 'att-own-root',
  name: 'Root',
  isSystemAdmin: true,
}

const FILES = {
  /** Belongs to alice's project, attached nowhere */
  theirs: 'theirs-1700000008001-aaaaaa.png',
  /** Belongs to alice's project and is attached to a ticket there */
  theirsAttached: 'attached-1700000008002-bbbbbb.png',
  /** Uploaded by alice without a project */
  alicesLoose: 'aliceloose-1700000008003-cccccc.png',
  /** Uploaded by eve without a project */
  evesLoose: 'eveloose-1700000008004-dddddd.png',
  /** Belongs to eve's project */
  evesProject: 'evesproject-1700000008005-eeeeee.png',
  /** Stored, with no Upload row (from before uploads were recorded) */
  unrecorded: 'unrecorded-1700000008006-ffffff.png',
} as const
/** A name no file has */
const MISSING = 'missing-1700000008007-gggggg.png'

const CONTENT = Buffer.from('not really a picture')

let storage: InMemoryStorage
let alicesTicket: string
let evesTicket: string

async function cleanup() {
  await db.upload.deleteMany({ where: { path: { in: Object.values(FILES) } } })
  await db.project.deleteMany({ where: { id: OTHER_PROJECT } })
  await db.user.deleteMany({ where: { id: { in: [eve.id, root.id] } } })
}

beforeEach(async () => {
  storage = new InMemoryStorage()
  setFileStorage(storage)
  for (const name of Object.values(FILES)) {
    await storage.writeFile(storage.join(getUploadRoot(), name), CONTENT)
  }

  await cleanup()
  await fixture.seed()
  await db.user.createMany({
    data: [eve, root].map((u) => ({ ...u, passwordHash: 'x' })),
  })
  await db.project.create({ data: { id: OTHER_PROJECT, name: 'Other', key: OTHER_KEY } })
  await db.role.create({
    data: {
      id: 'att-own-other-owner',
      name: 'Owner',
      projectId: OTHER_PROJECT,
      position: 0,
      isDefault: true,
      permissions: ROLE_PRESETS.Owner,
    },
  })
  await db.projectMember.create({
    data: { userId: eve.id, projectId: OTHER_PROJECT, roleId: 'att-own-other-owner' },
  })
  await db.column.create({
    data: { id: 'att-own-other-col', name: 'To Do', order: 0, projectId: OTHER_PROJECT },
  })
  await db.ticket.create({
    data: {
      id: 'att-own-eves-ticket',
      number: 1,
      title: "Eve's",
      order: 0,
      projectId: OTHER_PROJECT,
      columnId: 'att-own-other-col',
      creatorId: eve.id,
    },
  })
  evesTicket = 'att-own-eves-ticket'
  alicesTicket = await fixture.ticket('alices', 1, alice)

  await db.upload.createMany({
    data: [
      { path: FILES.theirs, uploaderId: alice.id, projectId: PROJECT },
      { path: FILES.theirsAttached, uploaderId: alice.id, projectId: PROJECT },
      { path: FILES.alicesLoose, uploaderId: alice.id, projectId: null },
      { path: FILES.evesLoose, uploaderId: eve.id, projectId: null },
      { path: FILES.evesProject, uploaderId: eve.id, projectId: OTHER_PROJECT },
    ],
  })
  await db.attachment.create({
    data: {
      ticketId: alicesTicket,
      filename: FILES.theirsAttached,
      mimeType: 'image/png',
      size: CONTENT.length,
      url: `/uploads/${FILES.theirsAttached}`,
      uploaderId: alice.id,
    },
  })
})

afterEach(() => {
  setFileStorage(new FilesystemStorage())
})

afterAll(async () => {
  await cleanup()
  await fixture.cleanup()
})

async function attach(as: FixtureUser, projectKey: string, ticketId: string, names: string[]) {
  session.user = as
  const response = await POST(
    jsonRequest({ attachments: names.map((filename) => ({ filename })) }),
    { params: Promise.resolve({ projectId: projectKey, ticketId }) },
  )
  return { status: response.status, body: await response.json() }
}

const attachAsEve = (...names: string[]) => attach(eve, OTHER_KEY, evesTicket, names)

/** The answer to a name that matches no file, with that name replaced. */
async function answerForNoSuchFile(name: string) {
  const answer = await attachAsEve(MISSING)
  expect(answer.status).toBe(400)
  return JSON.parse(JSON.stringify(answer).replaceAll(MISSING, name))
}

const projectOf = async (path: string) =>
  (await db.upload.findUnique({ where: { path }, select: { projectId: true } }))?.projectId

const attachmentsOf = (ticketId: string) =>
  db.attachment.findMany({ where: { ticketId }, select: { filename: true, ticketId: true } })

describe("a file of a project the caller cannot see, named in the caller's own project", () => {
  it.each([
    ['a file of the other project', FILES.theirs],
    ['a file of the other project that is attached there', FILES.theirsAttached],
    ["somebody else's file without a project", FILES.alicesLoose],
    ['a file nobody is recorded for', FILES.unrecorded],
  ])('%s is refused exactly like a name that matches no file', async (_name, file) => {
    const refused = await attachAsEve(file)

    expect(refused).toEqual(await answerForNoSuchFile(file))
    expect(refused.body).toEqual({ error: `${file} is not an uploaded file` })
    expect(await attachmentsOf(evesTicket)).toEqual([])
  })

  it.each([
    ['a file of the other project', FILES.theirs],
    ["the caller's own file", FILES.evesLoose],
  ])(
    '%s named twice is refused exactly like a name that matches no file named twice',
    async (_name, file) => {
      const refused = await attachAsEve(file, file)
      const noSuchFile = await attachAsEve(MISSING, MISSING)

      expect(refused.status).toBe(400)
      expect(refused).toEqual(JSON.parse(JSON.stringify(noSuchFile).replaceAll(MISSING, file)))
      expect(refused.body).toEqual({ error: `${file} is listed twice` })
      expect(await attachmentsOf(evesTicket)).toEqual([])
    },
  )

  it('leaves the file with its project and its people', async () => {
    await attachAsEve(FILES.theirs)
    await attachAsEve(FILES.alicesLoose)

    expect(await projectOf(FILES.theirs)).toBe(PROJECT)
    expect(await projectOf(FILES.alicesLoose)).toBeNull()
    expect(await canReadUpload(eve, FILES.theirs)).toBe(false)
    expect(await canReadUpload(eve, FILES.alicesLoose)).toBe(false)
    // Its project can still attach it: the refused request did not take it
    expect((await attach(bob, KEY, alicesTicket, [FILES.theirs])).status).toBe(201)
  })

  it('refuses the whole request when one of several files is not the caller’s', async () => {
    const refused = await attachAsEve(FILES.evesLoose, FILES.theirs)

    expect(refused).toEqual(await answerForNoSuchFile(FILES.theirs))
    expect(await attachmentsOf(evesTicket)).toEqual([])
    // Her own file was not given to the project by the failed request
    expect(await projectOf(FILES.evesLoose)).toBeNull()
  })

  it('holds in the other direction and for a member with every permission', async () => {
    expect(await attach(alice, KEY, alicesTicket, [FILES.evesProject])).toEqual({
      status: 400,
      body: { error: `${FILES.evesProject} is not an uploaded file` },
    })
    expect(await attach(alice, KEY, alicesTicket, [FILES.evesLoose])).toEqual({
      status: 400,
      body: { error: `${FILES.evesLoose} is not an uploaded file` },
    })
  })

  it('holds for a system admin: a file stays with one project', async () => {
    expect(await attach(root, KEY, alicesTicket, [FILES.evesProject])).toEqual({
      status: 400,
      body: { error: `${FILES.evesProject} is not an uploaded file` },
    })
    expect(await projectOf(FILES.evesProject)).toBe(OTHER_PROJECT)
  })
})

describe('a file the caller may attach', () => {
  it('a file of the project can be attached by any member who may edit the ticket', async () => {
    // Uploaded by alice for the project; bob is another member who may edit the ticket
    const attached = await attach(bob, KEY, alicesTicket, [FILES.theirs])

    expect(attached.status).toBe(201)
    expect(attached.body).toHaveLength(1)
    expect(attached.body[0]).toMatchObject({
      filename: FILES.theirs,
      url: `/uploads/${FILES.theirs}`,
      size: CONTENT.length,
      uploaderId: bob.id,
    })
    expect(await projectOf(FILES.theirs)).toBe(PROJECT)
  })

  it('a file its uploader stored without a project joins the project of the ticket', async () => {
    expect(await projectOf(FILES.evesLoose)).toBeNull()

    const attached = await attachAsEve(FILES.evesLoose, FILES.evesProject)

    expect(attached.status).toBe(201)
    expect(attached.body).toHaveLength(2)
    expect(await projectOf(FILES.evesLoose)).toBe(OTHER_PROJECT)
    expect(await projectOf(FILES.evesProject)).toBe(OTHER_PROJECT)
  })

  it('stays without a project when the attachment is refused for another reason', async () => {
    // The ticket is full
    const { maxAttachmentsPerTicket } = await getSystemSettings()
    await db.attachment.createMany({
      data: Array.from({ length: maxAttachmentsPerTicket }, (_, index) => ({
        ticketId: evesTicket,
        filename: `filler-${index}.png`,
        mimeType: 'image/png',
        size: 1,
        url: `/uploads/filler-17000000090${String(index).padStart(2, '0')}-aaaaaa.png`,
      })),
    })

    const refused = await attachAsEve(FILES.evesLoose)

    expect(refused.status).toBe(400)
    expect(refused.body.error).toContain('maximum attachments')
    expect(await projectOf(FILES.evesLoose)).toBeNull()
  })
})

describe('a ticket created with files (POST tickets with `attachments`)', () => {
  async function createWith(names: string[]) {
    session.user = eve
    const response = await CREATE_TICKET(
      jsonRequest({
        title: 'With files',
        columnId: 'att-own-other-col',
        attachments: names.map((filename) => ({ filename })),
      }),
      { params: Promise.resolve({ projectId: OTHER_KEY }) },
    )
    return { status: response.status, body: await response.json() }
  }

  const ticketCount = () => db.ticket.count({ where: { projectId: OTHER_PROJECT } })

  it("is refused as a whole when it names another project's file", async () => {
    const refused = await createWith([FILES.evesLoose, FILES.theirs])

    expect(refused).toEqual({
      status: 400,
      body: { error: `${FILES.theirs} is not an uploaded file` },
    })
    expect(await ticketCount()).toBe(1)
    expect(await projectOf(FILES.theirs)).toBe(PROJECT)
    expect(await projectOf(FILES.evesLoose)).toBeNull()
  })

  it("takes the creator's own file without a project into the project", async () => {
    const created = await createWith([FILES.evesLoose])

    expect(created.status).toBe(201)
    expect(await ticketCount()).toBe(2)
    expect(await projectOf(FILES.evesLoose)).toBe(OTHER_PROJECT)
  })
})
