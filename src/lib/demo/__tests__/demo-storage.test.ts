import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { demoStorage, uniqueDemoId } from '../demo-storage'

// The shared test setup replaces global.localStorage with a non-persisting
// vi.fn() stub. demoStorage needs a real backing store (and reset() relies on
// Object.keys(localStorage) to enumerate stored keys), so we install a working
// in-memory Storage here. Stored values are enumerable own properties; the
// Storage methods are non-enumerable so Object.keys() only returns real keys.
function createMemoryStorage(): Storage {
  // biome-ignore lint/suspicious/noExplicitAny: building a Storage polyfill
  const s: any = {}
  Object.defineProperties(s, {
    getItem: {
      value: (k: string) => (Object.hasOwn(s, k) ? s[k] : null),
      enumerable: false,
    },
    setItem: {
      value: (k: string, v: string) => {
        s[k] = String(v)
      },
      enumerable: false,
    },
    removeItem: {
      value: (k: string) => {
        delete s[k]
      },
      enumerable: false,
    },
    clear: {
      value: () => {
        for (const k of Object.keys(s)) delete s[k]
      },
      enumerable: false,
    },
    key: { value: (i: number) => Object.keys(s)[i] ?? null, enumerable: false },
    length: { get: () => Object.keys(s).length, enumerable: false },
  })
  return s as Storage
}

let PROJECT_ID: string

beforeEach(() => {
  global.localStorage = createMemoryStorage()
  demoStorage.initialize()
  PROJECT_ID = demoStorage.getProjects()[0].id
})

describe('initialize / reset', () => {
  it('seeds projects on first initialize', () => {
    expect(demoStorage.getProjects().length).toBeGreaterThan(0)
  })

  it('is idempotent — a second initialize does not duplicate', () => {
    const before = demoStorage.getProjects().length
    demoStorage.initialize()
    expect(demoStorage.getProjects().length).toBe(before)
  })

  it('reset clears mutations and re-seeds', () => {
    demoStorage.createProject({ name: 'Temp', key: 'TMP', color: '#000' })
    const seededCount = demoStorage.getProjects().length
    demoStorage.reset()
    expect(demoStorage.getProjects().length).toBe(seededCount - 1)
  })
})

describe('projects', () => {
  it('getProject returns the project or null', () => {
    expect(demoStorage.getProject(PROJECT_ID)?.id).toBe(PROJECT_ID)
    expect(demoStorage.getProject('nope')).toBeNull()
  })

  it('createProject adds a project and seeds its columns + counter', () => {
    const p = demoStorage.createProject({ name: 'New', key: 'NEW', color: '#fff' })
    expect(demoStorage.getProject(p.id)?.id).toBe(p.id)
    expect(demoStorage.getColumns(p.id)).toHaveLength(4)
    expect(demoStorage.getRoles(p.id).length).toBeGreaterThan(0)
  })

  it('updateProject merges fields or returns null for an unknown id', () => {
    const updated = demoStorage.updateProject(PROJECT_ID, { name: 'Renamed' })
    expect(updated?.name).toBe('Renamed')
    expect(demoStorage.updateProject('nope', { name: 'x' })).toBeNull()
  })

  it('deleteProject removes the project and its data', () => {
    const p = demoStorage.createProject({ name: 'Del', key: 'DEL', color: '#000' })
    demoStorage.deleteProject(p.id)
    expect(demoStorage.getProject(p.id)).toBeNull()
    expect(demoStorage.getColumns(p.id)).toEqual([])
  })
})

describe('tickets', () => {
  it('createTicket assigns an incrementing number and appends to the column', () => {
    const colId = demoStorage.getColumns(PROJECT_ID)[0].id
    const t1 = demoStorage.createTicket(PROJECT_ID, colId, { title: 'A' })
    const t2 = demoStorage.createTicket(PROJECT_ID, colId, { title: 'B' })
    expect(t2.number).toBe(t1.number + 1)
    expect(t2.order).toBe(t1.order + 1)
    expect(demoStorage.getTicket(PROJECT_ID, t1.id)?.title).toBe('A')
  })

  it('createTicket gives a position no ticket of any column holds', () => {
    const [first, second] = demoStorage.getColumns(PROJECT_ID)
    const a = demoStorage.createTicket(PROJECT_ID, first.id, { title: 'A' })
    const b = demoStorage.createTicket(PROJECT_ID, first.id, { title: 'B' })

    // The first ticket of another column: not position 0 again
    const c = demoStorage.createTicket(PROJECT_ID, second.id, { title: 'C' })

    expect(b.order).toBe(a.order + 1)
    expect(c.order).toBe(b.order + 1)
    const holders = demoStorage.getTickets(PROJECT_ID).filter((t) => t.order === c.order)
    expect(holders.map((t) => t.id)).toEqual([c.id])
  })

  it('gives tickets created in the same millisecond distinct ids', () => {
    const colId = demoStorage.getColumns(PROJECT_ID)[0].id
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_766_000_000_000)
    try {
      const created = ['A', 'B', 'C', 'D'].map((title) =>
        demoStorage.createTicket(PROJECT_ID, colId, { title }),
      )

      expect(new Set(created.map((t) => t.id)).size).toBe(4)
      // Each is stored and found under its own id
      for (const ticket of created) {
        expect(demoStorage.getTicket(PROJECT_ID, ticket.id)?.title).toBe(ticket.title)
      }
    } finally {
      now.mockRestore()
    }
  })

  it('never reuses the number of a deleted ticket, even the highest one', () => {
    const colId = demoStorage.getColumns(PROJECT_ID)[0].id
    const a = demoStorage.createTicket(PROJECT_ID, colId, { title: 'A' })
    demoStorage.deleteTicket(PROJECT_ID, a.id)

    const b = demoStorage.createTicket(PROJECT_ID, colId, { title: 'B' })

    expect(b.number).toBe(a.number + 1)
  })

  it('deleteTicket returns the ticket it deleted, or null when there is none', () => {
    const colId = demoStorage.getColumns(PROJECT_ID)[0].id
    const a = demoStorage.createTicket(PROJECT_ID, colId, { title: 'A' })

    expect(demoStorage.deleteTicket(PROJECT_ID, a.id)?.id).toBe(a.id)
    expect(demoStorage.deleteTicket(PROJECT_ID, a.id)).toBeNull()
  })

  it('restores a deleted ticket as it was, under its own id and number', () => {
    const colId = demoStorage.getColumns(PROJECT_ID)[0].id
    const label = demoStorage.createLabel(PROJECT_ID, { name: 'kept', color: '#0f0' })
    const a = demoStorage.createTicket(PROJECT_ID, colId, {
      title: 'A',
      environment: 'Production',
      labels: [label],
    })
    const b = demoStorage.createTicket(PROJECT_ID, colId, { title: 'B' })
    const comment = demoStorage.createComment(PROJECT_ID, a.id, { content: 'note' })
    const deleted = demoStorage.deleteTicket(PROJECT_ID, a.id)
    if (!deleted) throw new Error('expected the deleted ticket')

    const { ticket: restored, notes } = demoStorage.restoreTicket(PROJECT_ID, deleted)

    expect(notes).toEqual([])
    expect(restored).toEqual(a)
    expect(demoStorage.getTicket(PROJECT_ID, a.id)).toEqual(a)
    // Its comments were kept under its id
    expect(demoStorage.getComments(PROJECT_ID, a.id).map((c) => c.id)).toEqual([comment.id])
    // The restore did not spend a number
    expect(demoStorage.createTicket(PROJECT_ID, colId, { title: 'C' }).number).toBe(b.number + 1)
  })

  it('restores a ticket without what was deleted in the meantime, and says what', () => {
    const [firstColumn] = demoStorage.getColumns(PROJECT_ID)
    const column = demoStorage.createColumn(PROJECT_ID, { name: 'Gone soon' })
    const kept = demoStorage.createLabel(PROJECT_ID, { name: 'kept', color: '#0f0' })
    const gone = demoStorage.createLabel(PROJECT_ID, { name: 'gone', color: '#f00' })
    const sprint = demoStorage.createSprint(PROJECT_ID, { name: 'Short sprint' })
    const parent = demoStorage.createTicket(PROJECT_ID, firstColumn.id, { title: 'Parent' })
    const a = demoStorage.createTicket(PROJECT_ID, column.id, {
      title: 'A',
      labels: [kept, gone],
      sprintId: sprint.id,
      sprint,
      parentId: parent.id,
    })
    const deleted = demoStorage.deleteTicket(PROJECT_ID, a.id)
    if (!deleted) throw new Error('expected the deleted ticket')
    demoStorage.deleteLabel(PROJECT_ID, gone.id)
    demoStorage.deleteSprint(PROJECT_ID, sprint.id)
    demoStorage.deleteColumn(PROJECT_ID, column.id)
    demoStorage.deleteTicket(PROJECT_ID, parent.id)

    const { ticket: restored, notes } = demoStorage.restoreTicket(PROJECT_ID, deleted)

    expect(restored.id).toBe(a.id)
    expect(restored.number).toBe(a.number)
    expect(restored.labels.map((l) => l.name)).toEqual(['kept'])
    expect(restored.sprintId).toBeNull()
    expect(restored.columnId).toBe(firstColumn.id)
    expect(restored.parentId).toBeNull()
    expect(notes).toEqual([
      'without label "gone" (deleted)',
      'without its sprint "Short sprint" (deleted)',
      `in "${firstColumn.name}" (its column was deleted)`,
      'without its parent (deleted)',
    ])
  })

  it('refuses to restore a ticket whose id or number is in use', () => {
    const colId = demoStorage.getColumns(PROJECT_ID)[0].id
    const a = demoStorage.createTicket(PROJECT_ID, colId, { title: 'A' })

    expect(() => demoStorage.restoreTicket(PROJECT_ID, a)).toThrow('cannot be restored')
    expect(() =>
      demoStorage.restoreTicket(PROJECT_ID, { ...a, id: 'another-id', number: a.number }),
    ).toThrow('cannot be restored')
  })

  it('getTicket returns null for an unknown id and revives dates', () => {
    const colId = demoStorage.getColumns(PROJECT_ID)[0].id
    const t = demoStorage.createTicket(PROJECT_ID, colId, { title: 'A' })
    expect(demoStorage.getTicket(PROJECT_ID, t.id)?.createdAt).toBeInstanceOf(Date)
    expect(demoStorage.getTicket(PROJECT_ID, 'nope')).toBeNull()
  })

  it('updateTicket merges fields or returns null', () => {
    const colId = demoStorage.getColumns(PROJECT_ID)[0].id
    const t = demoStorage.createTicket(PROJECT_ID, colId, { title: 'A' })
    const updated = demoStorage.updateTicket(PROJECT_ID, t.id, { priority: 'high' })
    expect(updated?.priority).toBe('high')
    expect(demoStorage.updateTicket(PROJECT_ID, 'nope', {})).toBeNull()
  })

  it('deleteTicket removes the ticket', () => {
    const colId = demoStorage.getColumns(PROJECT_ID)[0].id
    const t = demoStorage.createTicket(PROJECT_ID, colId, { title: 'A' })
    demoStorage.deleteTicket(PROJECT_ID, t.id)
    expect(demoStorage.getTicket(PROJECT_ID, t.id)).toBeNull()
  })

  it('syncTickets replaces the ticket set wholesale', () => {
    demoStorage.syncTickets(PROJECT_ID, [])
    expect(demoStorage.getTickets(PROJECT_ID)).toEqual([])
  })
})

describe('ids of rows created within one millisecond', () => {
  // Ids are built from the clock. Two rows made in the same millisecond got
  // the same id, and updating or deleting one then hit the other as well.
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-01T12:00:00.000Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('gives two comments different ids, so deleting one keeps the other', () => {
    const first = demoStorage.createComment(PROJECT_ID, 't1', { content: 'first' })
    const second = demoStorage.createComment(PROJECT_ID, 't1', { content: 'second' })

    expect(second.id).not.toBe(first.id)
    demoStorage.deleteComment(PROJECT_ID, 't1', first.id)
    expect(demoStorage.getComments(PROJECT_ID, 't1').map((c) => c.content)).toEqual(['second'])
  })

  it('gives two comments on different tickets different ids', () => {
    const first = demoStorage.createComment(PROJECT_ID, 't1', { content: 'first' })
    const second = demoStorage.createComment(PROJECT_ID, 't2', { content: 'second' })

    expect(second.id).not.toBe(first.id)
  })

  it('gives two links different ids, so deleting one keeps the other', () => {
    const first = demoStorage.createTicketLink(PROJECT_ID, {
      sourceTicketId: 't1',
      targetTicketId: 't2',
      linkType: 'blocks',
    })
    const second = demoStorage.createTicketLink(PROJECT_ID, {
      sourceTicketId: 't1',
      targetTicketId: 't3',
      linkType: 'relates_to',
    })

    expect(second.id).not.toBe(first.id)
    demoStorage.deleteTicketLink(PROJECT_ID, first.id)
    expect(demoStorage.getTicketLinks(PROJECT_ID, 't1').map((l) => l.targetTicketId)).toEqual([
      't3',
    ])
  })

  it('gives two labels different ids, so deleting one keeps the other', () => {
    const first = demoStorage.createLabel(PROJECT_ID, { name: 'one', color: '#f00' })
    const second = demoStorage.createLabel(PROJECT_ID, { name: 'two', color: '#0f0' })

    expect(second.id).not.toBe(first.id)
    demoStorage.deleteLabel(PROJECT_ID, first.id)
    expect(demoStorage.getLabels(PROJECT_ID).map((l) => l.name)).toContain('two')
  })

  it('gives sprints, columns and tickets different ids too', () => {
    const colId = demoStorage.getColumns(PROJECT_ID)[0].id
    const ids = [
      demoStorage.createSprint(PROJECT_ID, { name: 'S1' }).id,
      demoStorage.createSprint(PROJECT_ID, { name: 'S2' }).id,
      demoStorage.createColumn(PROJECT_ID, { name: 'C1' }).id,
      demoStorage.createColumn(PROJECT_ID, { name: 'C2' }).id,
      demoStorage.createTicket(PROJECT_ID, colId, { title: 'T1' }).id,
      demoStorage.createTicket(PROJECT_ID, colId, { title: 'T2' }).id,
    ]

    expect(new Set(ids).size).toBe(ids.length)
  })

  it('does not hand out the id of a row that was deleted in the same millisecond', () => {
    const first = demoStorage.createComment(PROJECT_ID, 't1', { content: 'first' })
    demoStorage.deleteComment(PROJECT_ID, 't1', first.id)

    // An undo entry may still name the deleted comment
    expect(demoStorage.createComment(PROJECT_ID, 't1', { content: 'second' }).id).not.toBe(first.id)
  })

  it('uniqueDemoId avoids the ids it is given', () => {
    const taken = [{ id: `demo-thing-${Date.now()}` }, { id: `demo-thing-${Date.now()}-2` }]
    expect(uniqueDemoId('demo-thing', taken)).toBe(`demo-thing-${Date.now()}-3`)
  })
})

describe('comments', () => {
  it('creates, updates, and deletes comments', () => {
    const c = demoStorage.createComment(PROJECT_ID, 't1', { content: 'hi' })
    expect(demoStorage.getComments(PROJECT_ID, 't1')).toHaveLength(1)
    const updated = demoStorage.updateComment(PROJECT_ID, 't1', c.id, { content: 'edited' })
    expect(updated?.content).toBe('edited')
    expect(demoStorage.updateComment(PROJECT_ID, 't1', 'nope', { content: 'x' })).toBeNull()
    demoStorage.deleteComment(PROJECT_ID, 't1', c.id)
    expect(demoStorage.getComments(PROJECT_ID, 't1')).toEqual([])
  })
})

describe('ticket links', () => {
  it('creates a link and returns it for either endpoint', () => {
    const link = demoStorage.createTicketLink(PROJECT_ID, {
      sourceTicketId: 'a',
      targetTicketId: 'b',
      linkType: 'blocks',
    })
    expect(demoStorage.getTicketLinks(PROJECT_ID, 'a')).toHaveLength(1)
    expect(demoStorage.getTicketLinks(PROJECT_ID, 'b')).toHaveLength(1)
    expect(demoStorage.getTicketLinks(PROJECT_ID, 'c')).toEqual([])
    demoStorage.deleteTicketLink(PROJECT_ID, link.id)
    expect(demoStorage.getTicketLinks(PROJECT_ID, 'a')).toEqual([])
  })
})

describe('labels', () => {
  it('createLabel dedupes case-insensitively', () => {
    const a = demoStorage.createLabel(PROJECT_ID, { name: 'Bug', color: '#f00' })
    const b = demoStorage.createLabel(PROJECT_ID, { name: 'bug' })
    expect(b.id).toBe(a.id)
  })

  it('updateLabel cascades the change to tickets that use the label', () => {
    const colId = demoStorage.getColumns(PROJECT_ID)[0].id
    const label = demoStorage.createLabel(PROJECT_ID, { name: 'feat', color: '#0f0' })
    const t = demoStorage.createTicket(PROJECT_ID, colId, { title: 'A', labels: [label] })
    demoStorage.updateLabel(PROJECT_ID, label.id, { color: '#00f' })
    const updatedTicket = demoStorage.getTicket(PROJECT_ID, t.id)
    expect(updatedTicket?.labels[0].color).toBe('#00f')
  })

  it('deleteLabel removes the label from tickets', () => {
    const colId = demoStorage.getColumns(PROJECT_ID)[0].id
    const label = demoStorage.createLabel(PROJECT_ID, { name: 'rm', color: '#0f0' })
    const t = demoStorage.createTicket(PROJECT_ID, colId, { title: 'A', labels: [label] })
    demoStorage.deleteLabel(PROJECT_ID, label.id)
    expect(demoStorage.getLabels(PROJECT_ID).find((l) => l.id === label.id)).toBeUndefined()
    expect(demoStorage.getTicket(PROJECT_ID, t.id)?.labels).toEqual([])
  })
})

describe('sprints', () => {
  it('creates a sprint in planning status and reads it back with revived dates', () => {
    const s = demoStorage.createSprint(PROJECT_ID, {
      name: 'S1',
      startDate: new Date('2024-01-01'),
      endDate: new Date('2024-01-14'),
    })
    expect(s.status).toBe('planning')
    const read = demoStorage.getSprints(PROJECT_ID).find((x) => x.id === s.id)
    expect(read?.startDate).toBeInstanceOf(Date)
  })

  it('getActiveSprint returns the active one', () => {
    // Use a fresh project (no seeded sprints) so only our sprint is active.
    const fresh = demoStorage.createProject({ name: 'Fresh', key: 'FRSH', color: '#000' })
    expect(demoStorage.getActiveSprint(fresh.id)).toBeNull()
    const s = demoStorage.createSprint(fresh.id, { name: 'S1' })
    demoStorage.updateSprint(fresh.id, s.id, { status: 'active' })
    expect(demoStorage.getActiveSprint(fresh.id)?.id).toBe(s.id)
  })

  it('updateSprint returns null for an unknown id', () => {
    expect(demoStorage.updateSprint(PROJECT_ID, 'nope', {})).toBeNull()
  })

  it('deleteSprint clears the sprint from its tickets', () => {
    const colId = demoStorage.getColumns(PROJECT_ID)[0].id
    const s = demoStorage.createSprint(PROJECT_ID, { name: 'S1' })
    const t = demoStorage.createTicket(PROJECT_ID, colId, { title: 'A', sprintId: s.id })
    demoStorage.deleteSprint(PROJECT_ID, s.id)
    expect(demoStorage.getTicket(PROJECT_ID, t.id)?.sprintId).toBeNull()
  })
})

describe('sprint numbers', () => {
  function freshProject() {
    return demoStorage.createProject({ name: 'Numbers', key: 'NUM', color: '#000000' })
  }

  it('numbers sprints 1, 2, 3 in a new project', () => {
    const project = freshProject()

    const numbers = ['a', 'b', 'c'].map(
      (name) => demoStorage.createSprint(project.id, { name }).number,
    )

    expect(numbers).toEqual([1, 2, 3])
  })

  it.each([[''], ['   '], [undefined], [null]])(
    'names a sprint created with name %j "Sprint N"',
    (name) => {
      const project = freshProject()
      demoStorage.createSprint(project.id, { name: 'Jira Inspiration' })

      const sprint = demoStorage.createSprint(project.id, { name })

      expect(sprint.name).toBe('Sprint 2')
      expect(sprint.number).toBe(2)
    },
  )

  it('reports the number the next sprint will get without reserving it', () => {
    const project = freshProject()
    demoStorage.createSprint(project.id, { name: 'a' })
    const b = demoStorage.createSprint(project.id, { name: 'b' })
    demoStorage.deleteSprint(project.id, b.id)

    expect(demoStorage.getNextSprintNumber(project.id)).toBe(3)
    expect(demoStorage.getNextSprintNumber(project.id)).toBe(3)
    expect(demoStorage.createSprint(project.id, {}).number).toBe(3)
  })

  it('trims a custom name', () => {
    const project = freshProject()

    expect(demoStorage.createSprint(project.id, { name: '  Refinement ' }).name).toBe('Refinement')
  })

  it('never reuses the number of a deleted sprint', () => {
    const project = freshProject()
    demoStorage.createSprint(project.id, { name: 'a' })
    const b = demoStorage.createSprint(project.id, { name: 'b' })
    demoStorage.deleteSprint(project.id, b.id)

    expect(demoStorage.createSprint(project.id, { name: 'c' }).number).toBe(3)
  })

  it('numbers the seeded demo sprints in order and continues after them', () => {
    const seeded = demoStorage.getSprints(PROJECT_ID)

    expect(seeded.length).toBeGreaterThan(0)
    expect(seeded.map((s) => s.number)).toEqual(seeded.map((_, i) => i + 1))
    expect(demoStorage.createSprint(PROJECT_ID, {}).number).toBe(seeded.length + 1)
  })

  it('numbers sprints stored before numbering existed, keeping their order', () => {
    const project = freshProject()
    localStorage.setItem(
      `punt-demo-sprints-${project.id}`,
      JSON.stringify([
        { id: 'old-1', name: 'Old 1', status: 'completed', startDate: null, endDate: null },
        { id: 'old-2', name: 'Old 2', status: 'planning', startDate: null, endDate: null },
      ]),
    )

    expect(demoStorage.getSprints(project.id).map((s) => [s.id, s.number])).toEqual([
      ['old-1', 1],
      ['old-2', 2],
    ])
    expect(demoStorage.createSprint(project.id, {}).name).toBe('Sprint 3')
  })

  it('resets a cleared name to "Sprint N" on update and keeps the number', () => {
    const project = freshProject()
    const sprint = demoStorage.createSprint(project.id, { name: 'Jira Inspiration' })

    const updated = demoStorage.updateSprint(project.id, sprint.id, { name: '  ' })

    expect(updated?.name).toBe('Sprint 1')
    expect(updated?.number).toBe(1)
  })

  it('does not let an update change the number', () => {
    const project = freshProject()
    const sprint = demoStorage.createSprint(project.id, { name: 'a' })

    const updated = demoStorage.updateSprint(project.id, sprint.id, { name: 'b', number: 99 })

    expect(updated?.number).toBe(1)
  })
})

describe('members and roles', () => {
  it('getRoles computes member counts dynamically', () => {
    const roles = demoStorage.getRoles(PROJECT_ID)
    expect(roles.every((r) => typeof r.memberCount === 'number')).toBe(true)
  })

  it('addMember is a no-op for an unknown user', () => {
    const before = demoStorage.getMembers(PROJECT_ID).length
    demoStorage.addMember(PROJECT_ID, { userId: 'ghost', roleId: 'r1' })
    expect(demoStorage.getMembers(PROJECT_ID).length).toBe(before)
  })

  it('updateMember and removeMember operate on existing members', () => {
    const members = demoStorage.getMembers(PROJECT_ID)
    const member = members[0]
    const otherRole = demoStorage.getRoles(PROJECT_ID).find((r) => r.id !== member.roleId)
    if (otherRole) {
      demoStorage.updateMember(PROJECT_ID, member.id, { roleId: otherRole.id })
      const after = demoStorage.getMembers(PROJECT_ID).find((m) => m.id === member.id)
      // The list shows the role's name: it changes along with the id
      expect(after).toMatchObject({
        roleId: otherRole.id,
        role: { id: otherRole.id, name: otherRole.name },
      })
    }
    demoStorage.removeMember(PROJECT_ID, member.id)
    expect(
      demoStorage.getMembers(PROJECT_ID).find((m: { id: string }) => m.id === member.id),
    ).toBeUndefined()
  })

  it('a member who is added back has the person and the role the list shows', () => {
    const [member] = demoStorage.getMembers(PROJECT_ID)
    demoStorage.removeMember(PROJECT_ID, member.id)

    const added = demoStorage.addMember(PROJECT_ID, member)

    expect(demoStorage.getMembers(PROJECT_ID)).toContainEqual(
      expect.objectContaining({ id: added?.id, user: member.user, role: member.role }),
    )
  })

  it('repairs rows written by an older version: no person, or the name of the previous role', () => {
    const [member] = demoStorage.getMembers(PROJECT_ID)
    const role = demoStorage.getRoles(PROJECT_ID)[2]
    localStorage.setItem(
      `punt-demo-members-${PROJECT_ID}`,
      JSON.stringify([{ id: 'old', userId: member.userId, roleId: role.id, roleName: 'Owner' }]),
    )

    expect(demoStorage.getMembers(PROJECT_ID)).toMatchObject([
      { id: 'old', user: { id: member.userId, name: member.user.name }, role: { name: role.name } },
    ])
  })
})

describe('moveTicketToProject', () => {
  const OTHER = 'demo-project-2'

  it('gives the ticket the next number at the bottom of the first column, and keeps its content', () => {
    const source = demoStorage.getTickets(PROJECT_ID)
    const ticket = source[0]
    demoStorage.createComment(PROJECT_ID, ticket.id, { content: 'Goes along' })
    const before = demoStorage.getTickets(OTHER)
    const highest = Math.max(...before.map((t) => t.number))

    const moved = demoStorage.moveTicketToProject(PROJECT_ID, ticket.id, OTHER)

    expect(moved).toMatchObject({
      id: ticket.id,
      title: ticket.title,
      description: ticket.description,
      projectId: OTHER,
      number: highest + 1,
      columnId: demoStorage.getColumns(OTHER)[0].id,
      order: Math.max(...before.map((t) => t.order)) + 1,
      labels: [],
      sprintId: null,
      sprint: null,
      parentId: null,
      resolution: null,
      resolvedAt: null,
    })
    expect(demoStorage.getTicket(PROJECT_ID, ticket.id)).toBeNull()
    expect(demoStorage.getTicket(OTHER, ticket.id)).not.toBeNull()
    expect(demoStorage.getComments(OTHER, ticket.id).map((c) => c.content)).toEqual(['Goes along'])
    expect(demoStorage.getComments(PROJECT_ID, ticket.id)).toEqual([])
  })

  it('takes along comments written on a page that names the project by its key', () => {
    const [ticket] = demoStorage.getTickets(PROJECT_ID)
    const [from, to] = [PROJECT_ID, OTHER].map((id) => demoStorage.getProject(id)?.key as string)
    demoStorage.createComment(from, ticket.id, { content: 'By key' })

    demoStorage.moveTicketToProject(PROJECT_ID, ticket.id, OTHER)

    expect(demoStorage.getComments(to, ticket.id).map((c) => c.content)).toEqual(['By key'])
    expect(demoStorage.getComments(from, ticket.id)).toEqual([])
  })

  it('never gives the number it leaves behind to another ticket', () => {
    const highest = demoStorage
      .getTickets(PROJECT_ID)
      .reduce((a, b) => (a.number > b.number ? a : b))

    demoStorage.moveTicketToProject(PROJECT_ID, highest.id, OTHER)

    const next = demoStorage.createTicket(PROJECT_ID, highest.columnId, { title: 'Next' })
    expect(next.number).toBe(highest.number + 1)
  })

  it('removes its links and detaches its subtasks', () => {
    const [parent, child, other] = demoStorage.getTickets(PROJECT_ID)
    demoStorage.updateTicket(PROJECT_ID, child.id, { parentId: parent.id })
    for (const [sourceTicketId, targetTicketId] of [
      [parent.id, other.id],
      [other.id, child.id],
    ]) {
      demoStorage.createTicketLink(PROJECT_ID, {
        sourceTicketId,
        targetTicketId,
        linkType: 'blocks',
      })
    }

    demoStorage.moveTicketToProject(PROJECT_ID, parent.id, OTHER)

    expect(demoStorage.getTicket(PROJECT_ID, child.id)?.parentId).toBeNull()
    expect(demoStorage.getTicketLinks(PROJECT_ID, parent.id)).toEqual([])
    expect(demoStorage.getTicketLinks(PROJECT_ID, other.id)).toHaveLength(1)
  })

  it('drops an assignee and watchers who are not members of the target', () => {
    const [ticket] = demoStorage.getTickets(PROJECT_ID)
    const [stays, leaves] = demoStorage.getMembers(OTHER).slice(1)
    demoStorage.updateTicket(PROJECT_ID, ticket.id, {
      assigneeId: leaves.userId,
      assignee: leaves.user,
      watchers: [stays.user, leaves.user],
    })
    demoStorage.removeMember(OTHER, leaves.id)

    const moved = demoStorage.moveTicketToProject(PROJECT_ID, ticket.id, OTHER)

    expect(moved).toMatchObject({ assigneeId: null, assignee: null })
    expect(moved?.watchers.map((w) => w.id)).toEqual([stays.userId])
  })

  it('answers null for a ticket that is not there', () => {
    expect(demoStorage.moveTicketToProject(PROJECT_ID, 'gone', OTHER)).toBeNull()
  })
})

describe('users', () => {
  it('getUsers returns the demo roster and getUser resolves by id', () => {
    const users = demoStorage.getUsers()
    expect(users.length).toBeGreaterThan(0)
    expect(demoStorage.getUser(users[0].id)?.id).toBe(users[0].id)
    expect(demoStorage.getUser('nope')).toBeNull()
  })
})
