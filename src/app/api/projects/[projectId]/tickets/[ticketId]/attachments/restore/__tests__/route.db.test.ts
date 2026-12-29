/**
 * Undoing the removal of an attachment (real test database, real permission
 * checks, only the session is mocked; files are in an in-memory storage).
 *
 * DELETE .../attachments/[attachmentId] answers with an undo token: the row it
 * deleted, signed by the server for the user who deleted it. POST
 * .../attachments/restore takes tokens and nothing else, and puts back exactly
 * that row. Undo used to attach the file anew, which made a different
 * attachment: a new id, dated now, uploaded by whoever pressed undo.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type FixtureUser, jsonRequest, memberProject } from '@/__tests__/utils/member-project'
import { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import { FilesystemStorage, InMemoryStorage } from '@/lib/file-storage'
import { ATTACHMENT_UNDO_VERSION, issueUndoToken, UNDO_TOKEN_TTL_MS } from '@/lib/undo-token'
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

import { DELETE as TICKET_DELETE } from '../../../route'
import { DELETE } from '../../[attachmentId]/route'
import { POST as ATTACH } from '../../route'
import { POST as RESTORE } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const fixture = memberProject('att-undo', 'ATTUN')
const { alice, bob, mallory, key: KEY } = fixture

const UPLOADED_AT = new Date('2026-02-03T04:05:06.789Z')
const FILE = 'diagram-1700000000000-abc123.png'
const CONTENT = Buffer.from('not really a picture')

const pathOf = (filename: string) =>
  getFileStorage().join(process.cwd(), 'public', 'uploads', filename)

/** A file as POST /api/upload leaves it: stored, and recorded for the project. */
async function storeFile(filename = FILE) {
  await getFileStorage().writeFile(pathOf(filename), CONTENT)
  await db.upload.upsert({
    where: { path: filename },
    create: { path: filename, uploaderId: alice.id, projectId: fixture.projectId },
    update: { uploaderId: alice.id, projectId: fixture.projectId },
  })
}

/** An attachment of Alice's on a ticket, with its file in storage. */
async function seedAttachment(id: string, ticketId: string, filename = FILE) {
  await storeFile(filename)
  await db.attachment.create({
    data: {
      id,
      ticketId,
      filename,
      mimeType: 'image/png',
      size: CONTENT.length,
      url: `/uploads/${filename}`,
      uploaderId: alice.id,
      createdAt: UPLOADED_AT,
    },
  })
  return id
}

async function remove(ticketId: string, attachmentId: string) {
  const response = await DELETE(jsonRequest(undefined, 'DELETE'), {
    params: Promise.resolve({ projectId: KEY, ticketId, attachmentId }),
  })
  const body = await response.json()
  return { status: response.status, undoToken: body.undoToken as string }
}

async function restoreWith(ticketId: string, body: unknown) {
  const response = await RESTORE(jsonRequest(body), {
    params: Promise.resolve({ projectId: KEY, ticketId }),
  })
  return { status: response.status, body: await response.json() }
}

const restore = (ticketId: string, undoTokens: string[]) => restoreWith(ticketId, { undoTokens })

const rowsOf = (ticketId: string) =>
  db.$queryRaw<Record<string, unknown>[]>(
    Prisma.sql`SELECT * FROM "Attachment" WHERE "ticketId" = ${ticketId} ORDER BY id`,
  )

let ticket: string
let otherTicket: string

beforeEach(async () => {
  setFileStorage(new InMemoryStorage())
  await fixture.seed()
  ticket = await fixture.ticket('one', 1, alice)
  otherTicket = await fixture.ticket('two', 2, mallory)
  session.user = bob
})

afterEach(() => {
  setFileStorage(new FilesystemStorage())
  vi.restoreAllMocks()
})

afterAll(async () => {
  await db.upload.deleteMany({ where: { projectId: fixture.projectId } })
  await fixture.cleanup()
})

describe('undoing the removal of an attachment puts the same attachment back', () => {
  it('restores the row exactly: its id, its date and its uploader', async () => {
    await seedAttachment('att-undo-a', ticket)
    const before = await rowsOf(ticket)

    // Bob (attachments.manage_any) removes Alice's attachment, and undoes it
    const removed = await remove(ticket, 'att-undo-a')
    expect(removed.status).toBe(200)
    expect(removed.undoToken).toEqual(expect.any(String))
    expect(await rowsOf(ticket)).toEqual([])
    // The file is kept: there is something to restore
    expect(await getFileStorage().stat(pathOf(FILE))).toEqual({ size: CONTENT.length })

    const restored = await restore(ticket, [removed.undoToken])

    expect(restored.status).toBe(200)
    expect(restored.body.alreadyRestored).toEqual([])
    expect(restored.body.attachments).toEqual([
      expect.objectContaining({
        id: 'att-undo-a',
        uploaderId: alice.id,
        createdAt: UPLOADED_AT.toISOString(),
      }),
    ])
    expect(await rowsOf(ticket)).toEqual(before)
  })

  it('restores several attachments with one request, in the order given, or none', async () => {
    await seedAttachment('att-undo-a', ticket)
    await seedAttachment('att-undo-b', ticket, 'notes-1700000000001-def456.txt')
    const before = await rowsOf(ticket)
    const a = await remove(ticket, 'att-undo-a')
    const b = await remove(ticket, 'att-undo-b')

    const withABadOne = await restore(ticket, [a.undoToken, `${b.undoToken}x`])
    expect(withABadOne.status).toBe(400)
    expect(await rowsOf(ticket)).toEqual([])

    const both = await restore(ticket, [b.undoToken, a.undoToken])
    expect(both.status).toBe(200)
    expect(both.body.attachments.map((x: { id: string }) => x.id)).toEqual([
      'att-undo-b',
      'att-undo-a',
    ])
    expect(await rowsOf(ticket)).toEqual(before)
  })

  it('lets a member undo the removal of her own attachment', async () => {
    session.user = mallory
    await storeFile()
    const attached = await ATTACH(jsonRequest({ attachments: [{ filename: FILE }] }), {
      params: Promise.resolve({ projectId: KEY, ticketId: otherTicket }),
    })
    const [created] = await attached.json()
    const before = await rowsOf(otherTicket)

    const removed = await remove(otherTicket, created.id)
    const restored = await restore(otherTicket, [removed.undoToken])

    expect(restored.status).toBe(200)
    expect(await rowsOf(otherTicket)).toEqual(before)
  })

  it('restores the attachment of an uploader who was deleted since, attributed to the deleted account', async () => {
    await seedAttachment('att-undo-a', ticket)
    const removed = await remove(ticket, 'att-undo-a')
    await db.projectMember.deleteMany({ where: { userId: alice.id } })
    await db.ticket.updateMany({ where: { creatorId: alice.id }, data: { creatorId: null } })
    await db.user.delete({ where: { id: alice.id } })

    const restored = await restore(ticket, [removed.undoToken])

    expect(restored.status).toBe(200)
    expect(await rowsOf(ticket)).toEqual([
      expect.objectContaining({
        id: 'att-undo-a',
        uploaderId: null,
        deletedUploaderId: alice.id,
        createdAt: UPLOADED_AT,
      }),
    ])
  })
})

describe('only what the server removed for this user can be put back', () => {
  it.each([
    ['an attachment described in the request', { attachments: [{ filename: FILE }] }],
    ['a row in place of a token', { undoTokens: [{ attachment: { id: 'forged', url: 'x' } }] }],
    ['no tokens', { undoTokens: [] }],
    ['nothing', {}],
  ])('refuses %s', async (_name, body) => {
    await getFileStorage().writeFile(pathOf(FILE), CONTENT)

    const restored = await restoreWith(ticket, body)

    expect(restored.status).toBe(400)
    expect(await rowsOf(ticket)).toEqual([])
  })

  it('refuses a row the user made up and signed herself', async () => {
    session.user = mallory
    vi.stubEnv('AUTH_SECRET', 'a-secret-mallory-chose')
    const forged = issueUndoToken(
      {
        kind: 'attachment',
        projectId: fixture.projectId,
        userId: mallory.id,
        version: ATTACHMENT_UNDO_VERSION,
      },
      {
        attachment: {
          id: 'att-undo-forged',
          ticketId: otherTicket,
          filename: 'invoice.pdf',
          mimeType: 'application/pdf',
          size: 1,
          url: 'https://files.example.com/invoice.pdf',
          uploaderId: alice.id,
          createdAt: UPLOADED_AT,
        },
      },
    )
    vi.unstubAllEnvs()

    const restored = await restore(otherTicket, [forged as string])

    expect(restored.status).toBe(400)
    expect(await rowsOf(otherTicket)).toEqual([])
  })

  it('refuses a token that was issued to another user, and one of another kind', async () => {
    await seedAttachment('att-undo-a', ticket)
    const removed = await remove(ticket, 'att-undo-a')
    const doomed = await fixture.ticket('doomed', 3, alice)
    const deleted = await TICKET_DELETE(jsonRequest(undefined, 'DELETE'), {
      params: Promise.resolve({ projectId: KEY, ticketId: doomed }),
    })
    const ticketToken: string = (await deleted.json()).undoToken

    const ofAnotherKind = await restore(ticket, [ticketToken])
    session.user = mallory
    const byAnotherUser = await restore(ticket, [removed.undoToken])

    expect(ofAnotherKind.status).toBe(400)
    expect(byAnotherUser.status).toBe(403)
    expect(await rowsOf(ticket)).toEqual([])
  })

  it('refuses a token on another ticket than the one the attachment was on', async () => {
    await seedAttachment('att-undo-a', ticket)
    const removed = await remove(ticket, 'att-undo-a')

    const restored = await restore(otherTicket, [removed.undoToken])

    expect(restored.status).toBe(400)
    expect(await rowsOf(otherTicket)).toEqual([])
  })

  it('refuses a token after it has expired, and one made for another version of the row', async () => {
    await seedAttachment('att-undo-a', ticket)
    const removed = await remove(ticket, 'att-undo-a')
    const older = issueUndoToken(
      {
        kind: 'attachment',
        projectId: fixture.projectId,
        userId: bob.id,
        version: ATTACHMENT_UNDO_VERSION - 1,
      },
      { attachment: { id: 'att-undo-a', ticketId: ticket } },
    )

    const ofAnotherVersion = await restore(ticket, [older as string])
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + UNDO_TOKEN_TTL_MS + 1000)
    const late = await restore(ticket, [removed.undoToken])
    vi.restoreAllMocks()

    expect(ofAnotherVersion.status).toBe(410)
    expect(late.status).toBe(410)
    expect(late.body.error).toBe('This undo has expired')
    expect(await rowsOf(ticket)).toEqual([])
    expect((await restore(ticket, [removed.undoToken])).status).toBe(200)
  })

  it('refuses when the file is no longer stored, and does not spend the token', async () => {
    await seedAttachment('att-undo-a', ticket)
    const removed = await remove(ticket, 'att-undo-a')
    await getFileStorage().deleteFile(pathOf(FILE))

    const restored = await restore(ticket, [removed.undoToken])

    expect(restored.status).toBe(410)
    expect(restored.body.error).toBe(`${FILE} cannot be restored: its file is no longer stored`)
    expect(await rowsOf(ticket)).toEqual([])

    // The file comes back (restored from a backup, say): the undo still works
    await getFileStorage().writeFile(pathOf(FILE), CONTENT)
    expect((await restore(ticket, [removed.undoToken])).status).toBe(200)
  })

  it('refuses when the file was attached to a ticket again in the meantime', async () => {
    await seedAttachment('att-undo-a', ticket)
    const removed = await remove(ticket, 'att-undo-a')
    session.user = mallory
    await ATTACH(jsonRequest({ attachments: [{ filename: FILE }] }), {
      params: Promise.resolve({ projectId: KEY, ticketId: otherTicket }),
    })

    session.user = bob
    const restored = await restore(ticket, [removed.undoToken])

    expect(restored.status).toBe(409)
    expect(await rowsOf(ticket)).toEqual([])
  })

  it('refuses a user who is no longer a member of the project, and one who is not signed in', async () => {
    await seedAttachment('att-undo-a', ticket)
    const removed = await remove(ticket, 'att-undo-a')

    await db.projectMember.deleteMany({ where: { userId: bob.id } })
    const removedMember = await restore(ticket, [removed.undoToken])
    session.user = null
    const anonymous = await restore(ticket, [removed.undoToken])

    expect(removedMember.status).toBe(403)
    expect(anonymous.status).toBe(401)
    expect(await rowsOf(ticket)).toEqual([])
  })
})

describe('an attachment undo token is redeemed once', () => {
  it('answers a repeated restore with the attachment as it is, and writes nothing', async () => {
    await seedAttachment('att-undo-a', ticket)
    const before = await rowsOf(ticket)
    const removed = await remove(ticket, 'att-undo-a')
    expect((await restore(ticket, [removed.undoToken])).status).toBe(200)

    const again = await restore(ticket, [removed.undoToken])

    expect(again.status).toBe(200)
    expect(again.body.alreadyRestored).toEqual(['att-undo-a'])
    expect(again.body.attachments.map((x: { id: string }) => x.id)).toEqual(['att-undo-a'])
    expect(await rowsOf(ticket)).toEqual(before)
  })

  it('refuses the token of the first removal after the attachment was restored and removed again', async () => {
    await seedAttachment('att-undo-a', ticket)
    const first = await remove(ticket, 'att-undo-a')
    await restore(ticket, [first.undoToken])
    const second = await remove(ticket, 'att-undo-a')

    const replayed = await restore(ticket, [first.undoToken])

    expect(replayed.status).toBe(410)
    expect(replayed.body.error).toBe('This undo has already been used')
    expect(await rowsOf(ticket)).toEqual([])
    expect((await restore(ticket, [second.undoToken])).status).toBe(200)
  })

  it('restores once when the same token arrives twice at the same moment', async () => {
    await seedAttachment('att-undo-a', ticket)
    const removed = await remove(ticket, 'att-undo-a')

    const answers = await Promise.all([
      restore(ticket, [removed.undoToken]),
      restore(ticket, [removed.undoToken]),
    ])

    expect(answers.map((a) => a.status)).toEqual([200, 200])
    expect(answers.map((a) => a.body.alreadyRestored.length).sort()).toEqual([0, 1])
    expect(await rowsOf(ticket)).toHaveLength(1)
  })
})

describe('what an attachment token carries', () => {
  it('has the columns recorded for its version: a change needs a new version', () => {
    // The token holds a whole Attachment row, and one issued before a deploy
    // can be redeemed after it. If this fails, the model changed: raise
    // ATTACHMENT_UNDO_VERSION (and TICKET_SNAPSHOT_VERSION, whose snapshots
    // hold the same rows) and record the columns under the new version.
    const RECORDED: Record<number, string> = {
      1: 'createdAt filename id mimeType size ticketId uploaderId url',
      // The row says which deleted account uploaded it (see @/lib/deleted-users)
      2: 'createdAt deletedUploaderId filename id mimeType size ticketId uploaderId url',
    }

    expect(Object.keys(Prisma.AttachmentScalarFieldEnum).sort().join(' ')).toBe(
      RECORDED[ATTACHMENT_UNDO_VERSION],
    )
  })
})
