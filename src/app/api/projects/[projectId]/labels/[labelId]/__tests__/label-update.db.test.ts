/**
 * Integration tests for PATCH /api/projects/[projectId]/labels/[labelId]
 * (real test database and permission checks, only the session is mocked).
 * A label keeps its id and its tickets whatever is changed about it, and a
 * refused change leaves everything as it was (PUNT-498).
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { type LabelEvent, projectEvents } from '@/lib/events'

const PROJECT = 'label-update-project'
const KEY = 'LBL2'
const OTHER_PROJECT = 'label-update-other'
const OWNER = 'label-update-owner'
const VIEWER = 'label-update-viewer'
const LABEL = 'label-update-label'
const TAKEN = 'label-update-taken'
const FOREIGN = 'label-update-foreign'
const TAB_ID = 'label-tab-1'

const session = vi.hoisted(() => ({ userId: '' }))

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/auth-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-helpers')>()),
  requireAuth: vi.fn(async () => ({ id: session.userId, isSystemAdmin: false, isActive: true })),
}))

import { PATCH } from '../route'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

async function patchLabel(body: unknown, labelId = LABEL) {
  const events: LabelEvent[] = []
  const unsubscribe = projectEvents.subscribeToProject(PROJECT, (event) => {
    events.push(event as LabelEvent)
  })
  try {
    const response = await PATCH(
      new Request('http://localhost/api', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Tab-Id': TAB_ID },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ projectId: KEY, labelId }) },
    )
    return { status: response.status, body: await response.json(), events }
  } finally {
    unsubscribe()
  }
}

const stored = (id = LABEL) =>
  db.label.findUnique({
    where: { id },
    select: { name: true, color: true, tickets: { select: { number: true } } },
  })

const numbers = (label: Awaited<ReturnType<typeof stored>>) =>
  label?.tickets.map((ticket) => ticket.number).sort()

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: [PROJECT, OTHER_PROJECT] } } })
  await db.user.deleteMany({ where: { id: { in: [OWNER, VIEWER] } } })
}

beforeEach(async () => {
  await cleanup()
  session.userId = OWNER
  await db.user.createMany({
    data: [OWNER, VIEWER].map((id) => ({ id, username: id, name: id, passwordHash: 'x' })),
  })
  await db.project.createMany({
    data: [
      { id: PROJECT, name: 'Labels', key: KEY },
      { id: OTHER_PROJECT, name: 'Other labels', key: 'LBL3' },
    ],
  })
  await db.role.createMany({
    data: [
      {
        id: 'label-update-role-owner',
        name: 'Owner',
        projectId: PROJECT,
        position: 0,
        permissions: ['labels.manage'],
      },
      {
        id: 'label-update-role-viewer',
        name: 'Viewer',
        projectId: PROJECT,
        position: 2,
        permissions: [],
      },
    ],
  })
  await db.projectMember.createMany({
    data: [
      { userId: OWNER, projectId: PROJECT, roleId: 'label-update-role-owner' },
      { userId: VIEWER, projectId: PROJECT, roleId: 'label-update-role-viewer' },
    ],
  })
  await db.label.createMany({
    data: [
      { id: LABEL, name: 'bug', color: '#111111', projectId: PROJECT },
      { id: TAKEN, name: 'UI/UX', color: '#222222', projectId: PROJECT },
      { id: FOREIGN, name: 'foreign', color: '#333333', projectId: OTHER_PROJECT },
    ],
  })
  const column = await db.column.create({ data: { name: 'To Do', order: 0, projectId: PROJECT } })
  for (const number of [1, 2]) {
    await db.ticket.create({
      data: {
        number,
        order: number - 1,
        title: `Ticket ${number}`,
        projectId: PROJECT,
        columnId: column.id,
        labels: { connect: { id: LABEL } },
      },
    })
  }
})

afterAll(cleanup)

describe('PATCH /api/projects/[projectId]/labels/[labelId]', () => {
  it('changes name and colour and keeps the label on its tickets', async () => {
    const { status, body, events } = await patchLabel({ name: ' defect ', color: '#abcdef' })

    expect(status).toBe(200)
    expect(body).toMatchObject({ id: LABEL, name: 'defect', color: '#abcdef' })
    const label = await stored()
    expect(label).toMatchObject({ name: 'defect', color: '#abcdef' })
    expect(numbers(label)).toEqual([1, 2])
    expect(events).toEqual([
      expect.objectContaining({
        type: 'label.updated',
        projectId: PROJECT,
        labelId: LABEL,
        userId: OWNER,
        tabId: TAB_ID,
      }),
    ])
  })

  it('changes one field and leaves the other', async () => {
    await patchLabel({ color: '#abcdef' })
    expect(await stored()).toMatchObject({ name: 'bug', color: '#abcdef' })
    await patchLabel({ name: 'defect' })
    expect(await stored()).toMatchObject({ name: 'defect', color: '#abcdef' })
  })

  it('changes only the case of the name', async () => {
    const { status } = await patchLabel({ name: 'Bug' })
    expect(status).toBe(200)
    expect((await stored())?.name).toBe('Bug')
  })

  it.each(['UI/UX', 'ui/ux', ' Ui/Ux '])(
    'refuses the name of another label (%j) and changes nothing',
    async (name) => {
      const { status, body, events } = await patchLabel({ name, color: '#abcdef' })
      expect(status).toBe(409)
      expect(body).toEqual({ error: 'A label with this name already exists' })
      expect(await stored()).toMatchObject({ name: 'bug', color: '#111111' })
      expect(numbers(await stored())).toEqual([1, 2])
      expect(events).toEqual([])
    },
  )

  it('does not read "_" and "%" in a name as wildcards', async () => {
    expect((await patchLabel({ name: 'UI_UX' })).status).toBe(200)
    expect((await patchLabel({ name: '%' })).status).toBe(200)
  })

  it.each([
    [{}],
    [{ name: '' }],
    [{ name: '   ' }],
    [{ name: '   ', color: '#abcdef' }],
    [{ name: 'x'.repeat(51) }],
    [{ color: 'red' }],
    [{ color: '' }],
  ])('refuses %j and changes nothing', async (input) => {
    const { status, events } = await patchLabel(input)
    expect(status).toBe(400)
    expect(await stored()).toMatchObject({ name: 'bug', color: '#111111' })
    expect(events).toEqual([])
  })

  it("answers 404 for another project's label and for an unknown one", async () => {
    for (const id of [FOREIGN, 'no-such-label']) {
      const { status, body } = await patchLabel({ name: 'mine' }, id)
      expect(status).toBe(404)
      expect(body).toEqual({ error: 'Label not found' })
    }
    expect((await stored(FOREIGN))?.name).toBe('foreign')
  })

  it('needs labels.manage', async () => {
    session.userId = VIEWER
    expect((await patchLabel({ name: 'mine' })).status).toBe(403)
    expect((await stored())?.name).toBe('bug')
  })
})
