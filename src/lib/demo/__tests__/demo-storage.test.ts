import { beforeEach, describe, expect, it, vi } from 'vitest'
import { demoStorage } from '../demo-storage'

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

  it('restores a deleted ticket under its own id and number', () => {
    const colId = demoStorage.getColumns(PROJECT_ID)[0].id
    const a = demoStorage.createTicket(PROJECT_ID, colId, { title: 'A' })
    const b = demoStorage.createTicket(PROJECT_ID, colId, { title: 'B' })
    demoStorage.deleteTicket(PROJECT_ID, a.id)

    const restored = demoStorage.createTicket(
      PROJECT_ID,
      colId,
      { title: 'A', createdAt: a.createdAt },
      { id: a.id, number: a.number },
    )

    expect(restored.id).toBe(a.id)
    expect(restored.number).toBe(a.number)
    expect(restored.createdAt).toEqual(a.createdAt)
    // The restore did not spend a number
    expect(demoStorage.createTicket(PROJECT_ID, colId, { title: 'C' }).number).toBe(b.number + 1)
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
      const after = demoStorage
        .getMembers(PROJECT_ID)
        .find((m: { id: string }) => m.id === member.id)
      expect(after.roleId).toBe(otherRole.id)
    }
    demoStorage.removeMember(PROJECT_ID, member.id)
    expect(
      demoStorage.getMembers(PROJECT_ID).find((m: { id: string }) => m.id === member.id),
    ).toBeUndefined()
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
