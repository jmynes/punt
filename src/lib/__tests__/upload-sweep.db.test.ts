/**
 * The sweep that deletes stored files nothing refers to any more (real test
 * database, real handlers; files are in an in-memory storage).
 *
 * It deletes what users uploaded, so most of this file is about what it must
 * NOT delete: one test per condition of the rule, each with a file that meets
 * every other condition, and a control file beside it that is deleted.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { inTurn } from '@/__tests__/utils/interleave'
import { type FixtureUser, jsonRequest, memberProject } from '@/__tests__/utils/member-project'
import type { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import { FilesystemStorage, InMemoryStorage } from '@/lib/file-storage'
import { getUploadRoot } from '@/lib/serve-upload'
import { attachUploads, type ResolvedUploads } from '@/lib/ticket-attachments'
import { UNDO_TOKEN_TTL_MS } from '@/lib/undo-token'
import { claimEmbeddedUploads } from '@/lib/upload-access'
import { getFileStorage, setFileStorage } from '@/lib/upload-storage'
import { sweepUploads, UPLOAD_GRACE_PERIOD_MS, UPLOAD_TEXT_COLUMNS } from '@/lib/upload-sweep'

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))

const session = vi.hoisted(() => ({ user: null as FixtureUser | null }))

vi.mock('@/lib/auth-helpers', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/auth-helpers')>()
  return {
    ...original,
    requireAuth: vi.fn(async () => ({
      ...session.user,
      email: null,
      avatar: null,
      isActive: true,
    })),
  }
})

import { DELETE as REMOVE } from '@/app/api/projects/[projectId]/tickets/[ticketId]/attachments/[attachmentId]/route'
import { POST as RESTORE_ATTACHMENTS } from '@/app/api/projects/[projectId]/tickets/[ticketId]/attachments/restore/route'
import { POST as ATTACH } from '@/app/api/projects/[projectId]/tickets/[ticketId]/attachments/route'
import { DELETE as DELETE_TICKET } from '@/app/api/projects/[projectId]/tickets/[ticketId]/route'
import { POST as CREATE_BATCH } from '@/app/api/projects/[projectId]/tickets/batch/route'
import { POST as RESTORE_TICKETS } from '@/app/api/projects/[projectId]/tickets/restore/route'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const fixture = memberProject('upsweep', 'UPSWP')
const { alice, key: KEY, projectId } = fixture

const DAY = 24 * 60 * 60 * 1000
const daysAgo = (days: number) => new Date(Date.now() - days * DAY)

/** The file under test, and one that is always due: it shows that the sweep ran. */
const FILE = 'swp-report-1700000000000-abc123.png'
const CONTROL = 'swp-control-1700000000001-def456.png'

const pathOf = (name: string) => getFileStorage().join(getUploadRoot(), name)
const isStored = async (name: string) => (await getFileStorage().stat(pathOf(name))) !== null
const rowOf = (path: string) => db.upload.findUnique({ where: { path } })

/** A stored file with its row; `since`: how long nothing has referred to it. */
async function store(name: string, since: Date | null) {
  await getFileStorage().writeFile(pathOf(name), Buffer.from(name))
  await db.upload.create({
    data: { path: name, uploaderId: alice.id, projectId, unreferencedSince: since },
  })
}

const attachmentRow = (ticketId: string, url: string) => ({
  ticketId,
  url,
  filename: 'report.png',
  mimeType: 'image/png',
  size: 1,
  uploaderId: alice.id,
})

async function expectKept(name = FILE) {
  expect(await isStored(name)).toBe(true)
  expect(await rowOf(name)).not.toBeNull()
}

async function expectDeleted(name = FILE) {
  expect(await isStored(name)).toBe(false)
  expect(await rowOf(name)).toBeNull()
}

let ticket: string

async function removeUploads() {
  // A reference that outlives its test would keep the files of the next ones
  await db.systemSettings.updateMany({ data: { defaultAgentGuidance: null } })
  await db.upload.deleteMany({ where: { path: { startsWith: 'swp-' } } })
}

beforeEach(async () => {
  setFileStorage(new InMemoryStorage())
  await removeUploads()
  await fixture.seed()
  ticket = await fixture.ticket('one', 1, alice)
  session.user = alice
  vi.spyOn(console, 'info').mockImplementation(() => {})
})

afterEach(() => {
  setFileStorage(new FilesystemStorage())
  vi.restoreAllMocks()
})

afterAll(async () => {
  await removeUploads()
  await db.chatSession.deleteMany({ where: { userId: alice.id } })
  await fixture.cleanup()
})

describe('a file nothing refers to', () => {
  it('is marked first, and deleted only once the grace period is over', async () => {
    await store(FILE, null)
    const start = Date.now()

    await sweepUploads()
    await expectKept()
    const since = (await rowOf(FILE))?.unreferencedSince?.getTime() ?? 0
    expect(since).toBeGreaterThanOrEqual(start)
    expect(since).toBeLessThanOrEqual(Date.now())

    // Later sweeps do not move the date
    await sweepUploads(new Date(since + UPLOAD_GRACE_PERIOD_MS - 1000))
    await expectKept()
    expect((await rowOf(FILE))?.unreferencedSince?.getTime()).toBe(since)

    const result = await sweepUploads(new Date(since + UPLOAD_GRACE_PERIOD_MS + 1000))
    await expectDeleted()
    expect(result.deleted).toContain(FILE)
  })

  it('is named in the server log when it is deleted', async () => {
    await store(CONTROL, daysAgo(8))

    await sweepUploads()

    expect(vi.mocked(console.info).mock.calls.flat().join(' ')).toContain(CONTROL)
  })

  it('outlives every undo token: the grace period is longer than a token lives', () => {
    expect(UPLOAD_GRACE_PERIOD_MS).toBe(7 * DAY)
    expect(UPLOAD_GRACE_PERIOD_MS).toBeGreaterThan(2 * UNDO_TOKEN_TTL_MS)
  })
})

describe('a file past the grace period is kept', () => {
  beforeEach(async () => {
    await store(CONTROL, daysAgo(8))
  })

  /** Sweeps, and checks that the file stays while the control file goes. */
  async function sweepKeeps(name = FILE) {
    await sweepUploads()
    await expectDeleted(CONTROL)
    expect(await isStored(name)).toBe(true)
  }

  it('when it is attached to a ticket, and its date is taken back', async () => {
    await store(FILE, daysAgo(8))
    await db.attachment.create({ data: attachmentRow(ticket, `/uploads/${FILE}`) })

    await sweepKeeps()
    expect((await rowOf(FILE))?.unreferencedSince).toBeNull()
  })

  it('when it is attached to a ticket of another project', async () => {
    await store(FILE, daysAgo(8))
    const other = await db.project.create({
      data: {
        id: 'upsweep-other',
        name: 'Other',
        key: 'UPSWO',
        columns: { create: { id: 'upsweep-other-col', name: 'To Do', order: 0 } },
      },
    })
    try {
      const { id } = await db.ticket.create({
        data: {
          title: 'x',
          number: 1,
          order: 0,
          projectId: other.id,
          columnId: 'upsweep-other-col',
        },
      })
      await db.attachment.create({ data: attachmentRow(id, `/uploads/${FILE}`) })
      await sweepKeeps()
    } finally {
      await db.project.delete({ where: { id: other.id } })
    }
  })

  const EMBED = `See ![shot](/uploads/${FILE}) here`
  it.each<[string, () => Promise<unknown>]>([
    [
      'a description',
      () => db.ticket.update({ where: { id: ticket }, data: { description: EMBED } }),
    ],
    [
      'a description, with an origin and a base path',
      () =>
        db.ticket.update({
          where: { id: ticket },
          data: { description: `<img src="https://host.example/punt/uploads/${FILE}">` },
        }),
    ],
    ['a comment', () => db.comment.create({ data: { ticketId: ticket, content: EMBED } })],
    [
      'the old value of an activity entry',
      () =>
        db.ticketActivity.create({
          data: { ticketId: ticket, action: 'updated', field: 'description', oldValue: EMBED },
        }),
    ],
    [
      'the edit history',
      () =>
        db.ticketEdit.create({
          data: { ticketId: ticket, userId: alice.id, field: 'description', newValue: EMBED },
        }),
    ],
    [
      'a project description',
      () => db.project.update({ where: { id: projectId }, data: { description: EMBED } }),
    ],
    ['a sprint goal', () => db.sprint.create({ data: { projectId, name: 'S', goal: EMBED } })],
    [
      'a chat message',
      () =>
        db.chatSession.create({
          data: {
            name: 'c',
            userId: alice.id,
            messages: {
              create: { role: 'user', content: '-', metadata: { tool: [{ url: EMBED }] } },
            },
          },
        }),
    ],
    [
      'an avatar',
      () => db.user.update({ where: { id: alice.id }, data: { avatar: `/uploads/${FILE}` } }),
    ],
    [
      'a system setting',
      () =>
        db.systemSettings.upsert({
          where: { id: 'system-settings' },
          create: { id: 'system-settings', defaultAgentGuidance: EMBED },
          update: { defaultAgentGuidance: EMBED },
        }),
    ],
  ])('when it is embedded in %s', async (_name, embed) => {
    await store(FILE, daysAgo(8))
    await embed()

    await sweepKeeps()
    expect((await rowOf(FILE))?.unreferencedSince).toBeNull()
  })

  it('when the grace period is not over yet', async () => {
    await store(FILE, daysAgo(6.9))
    await sweepKeeps()
  })

  it('when it has no Upload row', async () => {
    await getFileStorage().writeFile(pathOf(FILE), Buffer.from('x'))
    await sweepKeeps()
  })

  it.each(['avatars/swp.webp', 'branding/logo-1.webp', '../swp-secret.png'])(
    'when its row names something POST /api/upload cannot have stored: %s',
    async (path) => {
      await getFileStorage().writeFile(pathOf(path), Buffer.from('x'))
      await db.upload.create({ data: { path, unreferencedSince: daysAgo(30) } })
      try {
        await sweepKeeps(path)
      } finally {
        await db.upload.deleteMany({ where: { path } })
      }
    },
  )

  it('and its row too, when this server does not have the file', async () => {
    // A process with another uploads directory on the same database must not
    // delete the records of files it cannot see
    await store(FILE, daysAgo(8))
    await getFileStorage().deleteFile(pathOf(FILE))

    await sweepUploads()

    await expectDeleted(CONTROL)
    expect(await rowOf(FILE)).not.toBeNull()
  })
})

describe('undo, and the date a file is unreferenced since', () => {
  const params = { projectId: KEY, get ticketId() { return ticket } } // biome-ignore format: one line
  const attach = async () => {
    const response = await ATTACH(jsonRequest({ attachments: [{ filename: FILE }] }), {
      params: Promise.resolve({ ...params }),
    })
    return { status: response.status, body: await response.json() }
  }
  const remove = async () => {
    const { id } = await db.attachment.findFirstOrThrow({ where: { ticketId: ticket } })
    const response = await REMOVE(jsonRequest(undefined, 'DELETE'), {
      params: Promise.resolve({ ...params, attachmentId: id }),
    })
    return (await response.json()).undoToken as string
  }
  const dateOf = async () => (await rowOf(FILE))?.unreferencedSince

  it('starts again when the file is attached and removed again', async () => {
    await store(FILE, daysAgo(6.99))

    expect((await attach()).status).toBe(201)
    expect(await dateOf()).toBeNull()
    const token = await remove()

    // A sweep a little later: the file had been unreferenced for nearly the
    // whole period before, and the removal can still be undone
    await sweepUploads(new Date(Date.now() + UNDO_TOKEN_TTL_MS - 1000))
    await expectKept()

    const restored = await RESTORE_ATTACHMENTS(jsonRequest({ undoTokens: [token] }), {
      params: Promise.resolve({ ...params }),
    })
    expect(restored.status).toBe(200)
    expect(await dateOf()).toBeNull()
  })

  it('is taken back when a deleted ticket is restored', async () => {
    const embedded = CONTROL
    await store(FILE, null)
    await store(embedded, null)
    await attach()
    await db.comment.create({
      data: { ticketId: ticket, content: `![x](/uploads/${embedded})\nnext line` },
    })

    const deleted = await DELETE_TICKET(jsonRequest(undefined, 'DELETE'), {
      params: Promise.resolve({ ...params }),
    })
    const { undoToken } = await deleted.json()
    await sweepUploads()
    expect(await dateOf()).not.toBeNull()
    expect((await rowOf(embedded))?.unreferencedSince).not.toBeNull()

    const response = await RESTORE_TICKETS(jsonRequest({ undoTokens: [undoToken] }), {
      params: Promise.resolve({ projectId: KEY }),
    })

    expect(response.status).toBe(200)
    expect(await dateOf()).toBeNull()
    expect((await rowOf(embedded))?.unreferencedSince).toBeNull()
  })

  it('is taken back by a pasted ticket whose description embeds the file', async () => {
    await store(FILE, daysAgo(6))

    const response = await CREATE_BATCH(
      jsonRequest({
        tickets: [
          {
            title: 'Copy',
            columnId: fixture.todoColumnId,
            description: `![x](/uploads/${FILE})`,
          },
        ],
      }),
      { params: Promise.resolve({ projectId: KEY }) },
    )

    expect(response.status).toBe(201)
    expect(await dateOf()).toBeNull()
  })

  it('is taken back by saving a text that embeds the file, whoever saves it', async () => {
    await store(FILE, daysAgo(6))
    await claimEmbeddedUploads(db, `![x](/uploads/${FILE})`, fixture.mallory.id, 'elsewhere')

    const row = await rowOf(FILE)
    expect(row?.unreferencedSince).toBeNull()
    // and nothing else about the file changes
    expect(row).toMatchObject({ projectId, uploaderId: alice.id })
  })
})

describe('a sweep while the file is being used again', () => {
  const resolved: ResolvedUploads = {
    files: [
      {
        filename: FILE,
        url: `/uploads/${FILE}`,
        size: 1,
        mediaType: 'image/png',
        mimeType: 'image/png',
        displayName: 'report.png',
      },
    ],
    maxAttachmentsPerTicket: 20,
  }

  /** Runs `write` in a transaction that commits only after a sweep has met it. */
  async function sweepDuring(write: (tx: Parameters<typeof attachUploads>[0]) => Promise<unknown>) {
    const written = Promise.withResolvers<void>()
    const commit = Promise.withResolvers<void>()
    const transaction = db.$transaction(
      async (tx) => {
        await write(tx)
        written.resolve()
        await commit.promise
      },
      { timeout: 30_000 },
    )
    await written.promise

    let finished = false
    const sweep = sweepUploads().then(() => {
      finished = true
    })
    await new Promise((resolve) => setTimeout(resolve, 500))
    const waited = !finished
    commit.resolve()
    await Promise.all([transaction, sweep])
    return waited
  }

  it('waits for the transaction that attaches it, and keeps it', async () => {
    await store(FILE, daysAgo(8))

    const waited = await sweepDuring((tx) => attachUploads(tx, ticket, resolved, alice.id))

    expect(waited).toBe(true)
    await expectKept()
    expect(await db.attachment.count({ where: { ticketId: ticket } })).toBe(1)
  })

  it('waits for the transaction that saves a text with it, and keeps it', async () => {
    await store(FILE, daysAgo(8))
    const content = `![x](/uploads/${FILE})`

    const waited = await sweepDuring(async (tx) => {
      await claimEmbeddedUploads(tx, content, alice.id, projectId)
      await tx.comment.create({ data: { ticketId: ticket, content } })
    })

    expect(waited).toBe(true)
    await expectKept()
  })

  it('does not mark a file that is being attached', async () => {
    await store(FILE, null)

    await sweepDuring((tx) => attachUploads(tx, ticket, resolved, alice.id))

    expect((await rowOf(FILE))?.unreferencedSince).toBeNull()
  })

  describe('never leaves an attachment without its file', () => {
    const attach = () =>
      ATTACH(jsonRequest({ attachments: [{ filename: FILE }] }), {
        params: Promise.resolve({ projectId: KEY, ticketId: ticket }),
      })
    const lockFile = (tx: Prisma.TransactionClient) =>
      tx.$queryRaw`SELECT id FROM "Upload" WHERE path = ${FILE} FOR UPDATE`

    async function expectAttached(response: Response) {
      expect(response.status).toBe(201)
      expect(await db.attachment.count({ where: { ticketId: ticket } })).toBe(1)
      await expectKept()
    }

    /** The file was gone first: refused like any name that matches no file. */
    async function expectRefused(response: Response) {
      expect(response.status).toBe(400)
      expect(await db.attachment.count({ where: { ticketId: ticket } })).toBe(0)
      await expectDeleted()
    }

    it('when attaching it comes first: the sweep keeps the file', async () => {
      await store(FILE, daysAgo(8))

      const [response, result] = await inTurn(lockFile, attach, () => sweepUploads())

      await expectAttached(response)
      expect(result.deleted).not.toContain(FILE)
    })

    it('when the sweep comes first: attaching it is refused', async () => {
      await store(FILE, daysAgo(8))

      const [result, response] = await inTurn(lockFile, () => sweepUploads(), attach)

      await expectRefused(response)
      expect(result.deleted).toContain(FILE)
    })

    it('when they meet wherever they happen to', async () => {
      // Which of the two wins is left to chance here; the tests above force each order
      for (let round = 0; round < 30; round++) {
        await removeUploads()
        await db.attachment.deleteMany({ where: { ticketId: ticket } })
        await store(FILE, daysAgo(8))

        const attachLater = async () => {
          if (round % 2 === 0) await new Promise((resolve) => setTimeout(resolve, round))
          return attach()
        }
        const [, response] = await Promise.all([sweepUploads(), attachLater()])

        if (response.status === 201) await expectAttached(response)
        else await expectRefused(response)
      }
      // Thirty rounds take a while on a busy machine
    }, 240_000)
  })

  it('two sweeps at once delete a file once', async () => {
    await store(FILE, daysAgo(8))

    const results = await Promise.all([sweepUploads(), sweepUploads()])

    expect(results.flatMap((r) => r.deleted).filter((name) => name === FILE)).toEqual([FILE])
    await expectDeleted()
  })
})

describe('the columns that are searched for a reference', () => {
  /**
   * Text and JSON columns that are not searched, with the reason. A new column
   * goes here only if nobody can put the address of an uploaded file in it.
   */
  const SHORT_NAMES = 'a short name or label, shown as plain text'
  const IDENTIFIER = 'an identifier, a hash or a secret'
  const CHOICE = 'one of a fixed set of values, or a list of them'
  const NOT_SEARCHED: Record<string, string> = {
    'User.username': IDENTIFIER,
    'User.email': IDENTIFIER,
    'User.name': SHORT_NAMES,
    'User.avatarColor': CHOICE,
    'User.passwordHash': IDENTIFIER,
    'User.totpSecret': IDENTIFIER,
    'User.totpRecoveryCodes': IDENTIFIER,
    'User.mcpApiKey': IDENTIFIER,
    'User.mcpApiKeyEncrypted': IDENTIFIER,
    'User.mcpApiKeyHint': IDENTIFIER,
    'User.anthropicApiKey': IDENTIFIER,
    'User.chatProvider': CHOICE,
    'User.claudeSessionEncrypted': IDENTIFIER,
    'User.enabledMcpServers': CHOICE,
    'Invitation.email': IDENTIFIER,
    'Invitation.token': IDENTIFIER,
    'Project.key': IDENTIFIER,
    'Project.color': CHOICE,
    'Project.repositoryProvider': CHOICE,
    'Project.webhookSecret': IDENTIFIER,
    'ProjectMember.overrides': CHOICE,
    'Role.name': SHORT_NAMES,
    'Role.color': CHOICE,
    'Role.permissions': CHOICE,
    'Column.name': SHORT_NAMES,
    'Column.icon': CHOICE,
    'Column.color': CHOICE,
    'Ticket.resolution': CHOICE,
    'Ticket.createdByAgentName': SHORT_NAMES,
    'Ticket.createdByAgentOwnerName': SHORT_NAMES,
    'Ticket.createdByAgentIdSnapshot': IDENTIFIER,
    'TicketEdit.field': CHOICE,
    'TicketActivity.action': CHOICE,
    'TicketActivity.field': CHOICE,
    'TicketActivity.agentName': SHORT_NAMES,
    'Label.name': SHORT_NAMES,
    'Label.color': CHOICE,
    'Comment.source': CHOICE,
    'Comment.agentName': SHORT_NAMES,
    'Attachment.filename': 'display text, never an address: the file is found by `url`',
    'Attachment.mimeType': CHOICE,
    'ProjectSprintSettings.doneColumnIds': IDENTIFIER,
    'ProjectSprintSettings.defaultStartTime': CHOICE,
    'ProjectSprintSettings.defaultEndTime': CHOICE,
    'ProjectSprintSettings.storyPointScale': CHOICE,
    'ChatMessage.role': CHOICE,
    'Agent.name': SHORT_NAMES,
    'Agent.apiKeyHash': IDENTIFIER,
  }
  /** Models that hold no text of a user's at all. */
  const MODELS_NOT_SEARCHED: Record<string, string> = {
    Account: 'OAuth accounts; nothing writes the table',
    Session: 'database sessions; nothing writes the table',
    RateLimit: 'counters and token ids',
    PasswordResetToken: 'token hashes',
    EmailVerificationToken: 'token hashes and an address',
    DeletedUser: 'the name and address of a deleted account; it keeps no avatar',
    Upload: 'the record of the file itself',
    SystemSettings: 'searched as a whole, every column (see "a system setting" above)',
  }

  const schema = readFileSync(join(process.cwd(), 'prisma', 'schema.prisma'), 'utf8')
  const textColumns = [...schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)].flatMap(
    ([, model, body]) =>
      [...body.matchAll(/^ {2}(\w+)\s+(?:String|Json)\b/gm)].map(([, field]) => ({ model, field })),
  )
  const searched = Object.entries(UPLOAD_TEXT_COLUMNS).flatMap(([model, fields]) =>
    fields.map((field) => `${model}.${field}`),
  )

  it('are every text column of the schema, or there is a reason why not', () => {
    expect(textColumns.length).toBeGreaterThan(100)
    const undecided = textColumns
      .filter(({ model }) => !(model in MODELS_NOT_SEARCHED))
      // Keys and references
      .filter(({ field }) => field !== 'id' && !field.endsWith('Id'))
      .map(({ model, field }) => `${model}.${field}`)
      .filter((column) => !searched.includes(column) && !(column in NOT_SEARCHED))
    expect(undecided).toEqual([])
  })

  it('exist, and are not on the other list as well', () => {
    const existing = new Set(textColumns.map(({ model, field }) => `${model}.${field}`))
    expect(searched.filter((column) => !existing.has(column))).toEqual([])
    expect(Object.keys(NOT_SEARCHED).filter((column) => !existing.has(column))).toEqual([])
    expect(searched.filter((column) => column in NOT_SEARCHED)).toEqual([])
  })
})
