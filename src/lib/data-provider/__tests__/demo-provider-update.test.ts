/**
 * `DemoDataProvider.updateTicket` against the real demo storage: an update
 * that says where the ticket goes is a placement, carried out by the rule the
 * server uses (src/lib/ticket-order.ts), never a property written on the
 * ticket (PUNT-466 #9).
 */

import { beforeEach, describe, expect, it } from 'vitest'
import { demoStorage } from '@/lib/demo/demo-storage'
import { compareTicketRank } from '@/lib/ticket-order'
import { DemoDataProvider } from '../demo-provider'

// The shared test setup replaces global.localStorage with a stub that stores
// nothing; demo storage needs one that does (see demo-storage.test.ts)
function createMemoryStorage(): Storage {
  // biome-ignore lint/suspicious/noExplicitAny: building a Storage polyfill
  const s: any = {}
  Object.defineProperties(s, {
    getItem: { value: (k: string) => (Object.hasOwn(s, k) ? s[k] : null), enumerable: false },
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

let provider: DemoDataProvider
let P: string
let todo: string
let doing: string
let done: string
const idOf = new Map<string, string>()
const id = (name: string) => idOf.get(name) ?? name

/** Each column's tickets by name, top to bottom, as a reload would show them. */
function board() {
  const names = new Map([...idOf].map(([name, ticketId]) => [ticketId, name]))
  const column = (columnId: string) =>
    demoStorage
      .getTickets(P)
      .filter((t) => t.columnId === columnId)
      .sort(compareTicketRank)
      .map((t) => names.get(t.id) ?? t.id)
  return { todo: column(todo), doing: column(doing), done: column(done) }
}

function expectUniqueRanks() {
  const ranks = demoStorage.getTickets(P).map((t) => t.order)
  expect(new Set(ranks).size).toBe(ranks.length)
}

beforeEach(() => {
  global.localStorage = createMemoryStorage()
  provider = new DemoDataProvider()
  P = demoStorage.createProject({ name: 'Placement', key: 'PLC', color: '#888888' }).id
  const columns = demoStorage.getColumns(P)
  const columnId = (name: string) => {
    const column = columns.find((c) => c.name === name)
    if (!column) throw new Error(`no column ${name}`)
    return column.id
  }
  todo = columnId('To Do')
  doing = columnId('In Progress')
  done = columnId('Done')

  idOf.clear()
  for (const [name, column] of [
    ['a', todo],
    ['b', todo],
    ['c', todo],
    ['x', doing],
    ['y', doing],
    ['z', done],
  ] as const) {
    idOf.set(name, demoStorage.createTicket(P, column, { title: name }).id)
  }
})

describe('DemoDataProvider.updateTicket places tickets', () => {
  it('directly above the ticket named, without storing the neighbour on the ticket', async () => {
    const saved = await provider.updateTicket(P, id('c'), { beforeTicketId: id('a') })

    expect(board().todo).toEqual(['c', 'a', 'b'])
    expectUniqueRanks()
    for (const ticket of [saved, ...demoStorage.getTickets(P)]) {
      expect(ticket).not.toHaveProperty('beforeTicketId')
      expect(ticket).not.toHaveProperty('afterTicketId')
    }
  })

  it('directly below the ticket named, also in another column', async () => {
    const saved = await provider.updateTicket(P, id('a'), {
      columnId: doing,
      afterTicketId: id('x'),
    })

    expect(board()).toEqual({ todo: ['b', 'c'], doing: ['x', 'a', 'y'], done: ['z'] })
    expect(saved.columnId).toBe(doing)
    expect(saved).not.toHaveProperty('afterTicketId')
    expectUniqueRanks()
  })

  it('at the bottom of a column it is moved to without a position', async () => {
    await provider.updateTicket(P, id('a'), { columnId: doing })

    expect(board()).toEqual({ todo: ['b', 'c'], doing: ['x', 'y', 'a'], done: ['z'] })
    expectUniqueRanks()
  })

  it('at a rank, shifting the tickets it passes instead of sharing their rank', async () => {
    const top = demoStorage.getTicket(P, id('a'))?.order ?? 0

    await provider.updateTicket(P, id('c'), { order: top })

    expect(board().todo).toEqual(['c', 'a', 'b'])
    expectUniqueRanks()
  })

  it('leaves the ticket where it is when the column is the one it is in', async () => {
    const before = demoStorage.getTickets(P).map((t) => [t.id, t.order])

    const saved = await provider.updateTicket(P, id('a'), { columnId: todo, priority: 'high' })

    expect(saved.priority).toBe('high')
    expect(demoStorage.getTickets(P).map((t) => [t.id, t.order])).toEqual(before)
  })

  it('a ticket another one moved past keeps its updatedAt', async () => {
    const before = demoStorage.getTicket(P, id('a'))?.updatedAt

    await provider.updateTicket(P, id('c'), { beforeTicketId: id('a') })

    expect(demoStorage.getTicket(P, id('a'))?.updatedAt).toEqual(before)
  })
})

describe('DemoDataProvider.updateTicket couples resolution and status, as the server does', () => {
  it('a resolution moves the ticket to the bottom of Done', async () => {
    const saved = await provider.updateTicket(P, id('a'), { resolution: 'Duplicate' })

    expect(saved).toMatchObject({ columnId: done, resolution: 'Duplicate' })
    expect(saved.resolvedAt).not.toBeNull()
    expect(board()).toEqual({ todo: ['b', 'c'], doing: ['x', 'y'], done: ['z', 'a'] })
    expectUniqueRanks()
  })

  it('a move to Done resolves the ticket, a move out of it reopens it', async () => {
    const resolved = await provider.updateTicket(P, id('x'), { columnId: done })
    expect(resolved.resolution).toBe('Done')
    expect(resolved.resolvedAt).not.toBeNull()

    const reopened = await provider.updateTicket(P, id('x'), {
      columnId: todo,
      beforeTicketId: id('a'),
    })
    expect(reopened).toMatchObject({ columnId: todo, resolution: null, resolvedAt: null })
    expect(board().todo).toEqual(['x', 'a', 'b', 'c'])
    expectUniqueRanks()
  })

  it('a field edit does neither', async () => {
    const saved = await provider.updateTicket(P, id('a'), { priority: 'low', storyPoints: 2 })

    expect(saved).toMatchObject({ columnId: todo, resolution: null, priority: 'low' })
    expect(board().todo).toEqual(['a', 'b', 'c'])
  })
})
