/**
 * Who may change the attachments of a ticket (real test database, real
 * permission checks; only the session is mocked, files are in an in-memory
 * storage).
 *
 * The attachments of a ticket are part of the ticket, like its links: changing
 * them needs the right to edit that ticket. Project membership used to be
 * enough to attach a file to anybody's ticket.
 *
 *   attach          the right to edit the ticket
 *   remove          the right to edit the ticket, for the user's own file;
 *                   `attachments.manage_any` for any file of any ticket
 *   undo a removal  what removing takes, checked again
 *
 * `mallory` has the default Member role: she may create tickets and edit her
 * own. `bob` is an Admin: he may edit any ticket and moderates attachments.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type FixtureUser, jsonRequest, memberProject } from '@/__tests__/utils/member-project'
import { db } from '@/lib/db'
import { FilesystemStorage, InMemoryStorage } from '@/lib/file-storage'
import type { Permission } from '@/lib/permissions'
import { getFileStorage, setFileStorage } from '@/lib/upload-storage'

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

import { DELETE } from '../[attachmentId]/route'
import { POST as RESTORE } from '../restore/route'
import { GET, POST } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const fixture = memberProject('att-perm', 'ATTPM')
const { alice, bob, mallory, key: KEY } = fixture

const CONTENT = Buffer.from('not really a picture')
let fileCount = 0

/** A file in the upload storage, as POST /api/upload leaves it. */
async function storedFile(): Promise<string> {
  const filename = `evidence-170000000000${fileCount++}-abc123.png`
  const storage = getFileStorage()
  await storage.writeFile(storage.join(process.cwd(), 'public', 'uploads', filename), CONTENT)
  // As POST /api/upload leaves it: recorded for the project
  await db.upload.upsert({
    where: { path: filename },
    create: { path: filename, projectId: fixture.projectId },
    update: { projectId: fixture.projectId },
  })
  return filename
}

/** An attachment that is already on a ticket (attached before, by `uploader`). */
async function existingAttachment(id: string, ticketId: string, uploader: FixtureUser) {
  const filename = await storedFile()
  await db.attachment.create({
    data: {
      id,
      ticketId,
      filename,
      mimeType: 'image/png',
      size: CONTENT.length,
      url: `/uploads/${filename}`,
      uploaderId: uploader.id,
    },
  })
  return id
}

const paramsOf = (ticketId: string) => Promise.resolve({ projectId: KEY, ticketId })

async function attach(as: FixtureUser, ticketId: string) {
  session.user = as
  const filename = await storedFile()
  const response = await POST(jsonRequest({ attachments: [{ filename }] }), {
    params: paramsOf(ticketId),
  })
  return { status: response.status, body: await response.json() }
}

async function remove(as: FixtureUser, ticketId: string, attachmentId: string) {
  session.user = as
  const response = await DELETE(jsonRequest(undefined, 'DELETE'), {
    params: Promise.resolve({ projectId: KEY, ticketId, attachmentId }),
  })
  const body = await response.json()
  return { status: response.status, body, undoToken: body.undoToken as string }
}

async function restore(as: FixtureUser, ticketId: string, undoToken: string) {
  session.user = as
  const response = await RESTORE(jsonRequest({ undoTokens: [undoToken] }), {
    params: paramsOf(ticketId),
  })
  return { status: response.status, body: await response.json() }
}

const idsOn = async (ticketId: string) =>
  (await db.attachment.findMany({ where: { ticketId }, orderBy: { id: 'asc' } })).map((a) => a.id)

/** Give the Member role (Mallory's) exactly these permissions. */
const memberMay = (permissions: Permission[]) =>
  db.role.update({ where: { id: 'att-perm-role-member' }, data: { permissions } })

let alicesTicket: string
let mallorysTicket: string

beforeEach(async () => {
  setFileStorage(new InMemoryStorage())
  await fixture.seed()
  alicesTicket = await fixture.ticket('alices', 1, alice)
  mallorysTicket = await fixture.ticket('mallorys', 2, mallory)
})

afterEach(() => {
  setFileStorage(new FilesystemStorage())
})

afterAll(async () => {
  await db.upload.deleteMany({ where: { path: { startsWith: 'evidence-170000000000' } } })
  await fixture.cleanup()
})

describe('attaching a file needs the right to edit the ticket', () => {
  it("refuses a member who may not edit somebody else's ticket", async () => {
    const { status, body } = await attach(mallory, alicesTicket)

    expect(status).toBe(403)
    expect(body.error).toMatch(/^Forbidden/)
    expect(await idsOn(alicesTicket)).toEqual([])
  })

  it('lets a member attach to her own ticket', async () => {
    const { status, body } = await attach(mallory, mallorysTicket)

    expect(status).toBe(201)
    expect(await idsOn(mallorysTicket)).toEqual([body[0].id])
  })

  it('lets a member who may edit any ticket attach to any', async () => {
    expect((await attach(bob, alicesTicket)).status).toBe(201)
    expect((await attach(bob, mallorysTicket)).status).toBe(201)
  })

  it('refuses a member who may not edit tickets at all, on her own ticket too', async () => {
    await memberMay(['attachments.manage_any'])

    expect((await attach(mallory, mallorysTicket)).status).toBe(403)
    expect(await idsOn(mallorysTicket)).toEqual([])
  })

  it('still lets every member read the attachments', async () => {
    await existingAttachment('att-perm-a', alicesTicket, alice)
    session.user = mallory

    const response = await GET(new Request('http://localhost/api'), {
      params: paramsOf(alicesTicket),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([expect.objectContaining({ id: 'att-perm-a' })])
  })
})

describe('removing an attachment', () => {
  it('lets a member remove her own file from her own ticket', async () => {
    await existingAttachment('att-perm-a', mallorysTicket, mallory)

    expect((await remove(mallory, mallorysTicket, 'att-perm-a')).status).toBe(200)
    expect(await idsOn(mallorysTicket)).toEqual([])
  })

  it('refuses her own file on a ticket she may not edit', async () => {
    // Attached when membership was enough
    await existingAttachment('att-perm-a', alicesTicket, mallory)

    const { status, body } = await remove(mallory, alicesTicket, 'att-perm-a')

    expect(status).toBe(403)
    expect(body.error).toMatch(/^Forbidden/)
    expect(await idsOn(alicesTicket)).toEqual(['att-perm-a'])
  })

  it("refuses somebody else's file, on her own ticket too", async () => {
    await existingAttachment('att-perm-a', mallorysTicket, bob)

    expect((await remove(mallory, mallorysTicket, 'att-perm-a')).status).toBe(403)
    expect(await idsOn(mallorysTicket)).toEqual(['att-perm-a'])
  })

  it('lets a moderator of attachments remove any file from any ticket', async () => {
    await existingAttachment('att-perm-a', alicesTicket, alice)
    await existingAttachment('att-perm-b', alicesTicket, mallory)
    // Moderation alone: no right to edit tickets
    await memberMay(['attachments.manage_any'])

    expect((await remove(mallory, alicesTicket, 'att-perm-a')).status).toBe(200)
    expect((await remove(mallory, alicesTicket, 'att-perm-b')).status).toBe(200)
    expect(await idsOn(alicesTicket)).toEqual([])
  })
})

describe('undoing a removal takes what the removal took', () => {
  it('puts her own file back on her own ticket', async () => {
    await existingAttachment('att-perm-a', mallorysTicket, mallory)
    const removed = await remove(mallory, mallorysTicket, 'att-perm-a')

    expect((await restore(mallory, mallorysTicket, removed.undoToken)).status).toBe(200)
    expect(await idsOn(mallorysTicket)).toEqual(['att-perm-a'])
  })

  it('refuses once she may no longer edit the ticket, and keeps the undo for later', async () => {
    await existingAttachment('att-perm-a', mallorysTicket, mallory)
    const removed = await remove(mallory, mallorysTicket, 'att-perm-a')
    // The ticket is now somebody else's
    await db.ticket.update({ where: { id: mallorysTicket }, data: { creatorId: alice.id } })

    const refused = await restore(mallory, mallorysTicket, removed.undoToken)

    expect(refused.status).toBe(403)
    expect(await idsOn(mallorysTicket)).toEqual([])

    // Not spent by the refusal
    await db.ticket.update({ where: { id: mallorysTicket }, data: { creatorId: mallory.id } })
    expect((await restore(mallory, mallorysTicket, removed.undoToken)).status).toBe(200)
    expect(await idsOn(mallorysTicket)).toEqual(['att-perm-a'])
  })

  it("lets a moderator put back somebody else's file he removed", async () => {
    await existingAttachment('att-perm-a', alicesTicket, mallory)
    const removed = await remove(bob, alicesTicket, 'att-perm-a')

    expect((await restore(bob, alicesTicket, removed.undoToken)).status).toBe(200)
    expect(await idsOn(alicesTicket)).toEqual(['att-perm-a'])
  })

  it('refuses a moderator who is one no longer', async () => {
    await existingAttachment('att-perm-a', alicesTicket, mallory)
    const removed = await remove(bob, alicesTicket, 'att-perm-a')
    await db.projectMember.updateMany({
      where: { userId: bob.id },
      data: { roleId: 'att-perm-role-member' },
    })

    expect((await restore(bob, alicesTicket, removed.undoToken)).status).toBe(403)
    expect(await idsOn(alicesTicket)).toEqual([])
  })
})
