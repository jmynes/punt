/**
 * Every MCP tool that acts on a label, column or sprint by name acts on the
 * one that is named, or answers with the candidates and sends no change
 * (PUNT-435, PUNT-436). The tools are the real ones; the API is a stand-in
 * that records the requests.
 */

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { registerColumnTools } from '../../../mcp/src/tools/columns'
import { registerLabelTools } from '../../../mcp/src/tools/labels'
import { findMember } from '../../../mcp/src/tools/members'
import { registerSprintTools } from '../../../mcp/src/tools/sprints'
import { registerTicketTools } from '../../../mcp/src/tools/tickets'

type ToolResult = { content: Array<{ text: string }>; isError?: boolean }
type Handler = (args: Record<string, unknown>) => Promise<ToolResult>

const tools = new Map<string, Handler>()
const server = {
  tool: (name: string, _description: string, _schema: unknown, handler: Handler) => {
    tools.set(name, handler)
  },
}
registerColumnTools(server as never)
registerLabelTools(server as never)
registerSprintTools(server as never)
registerTicketTools(server as never)

// In the order that used to go wrong: the longer names first
const SPRINTS = [
  { id: 's10', name: 'Sprint 10', number: 10, status: 'planning' },
  { id: 's11', name: 'Sprint 11', number: 11, status: 'active' },
  { id: 's1', name: 'Sprint 1', number: 1, status: 'planning' },
]
const COLUMNS = [
  { id: 'c-not', name: 'Not Done', order: 0 },
  { id: 'c-review', name: 'Code Review', order: 1 },
  { id: 'c-review2', name: 'Design Review', order: 2 },
  { id: 'c-done', name: 'Done', order: 3 },
]
const LABELS = [
  { id: 'l-uiux', name: 'UI/UX', color: '#111111' },
  { id: 'l-ux', name: 'ux', color: '#222222' },
  { id: 'l-back', name: 'Backend', color: '#333333' },
]
const ticket = (number: number, over: Record<string, unknown> = {}) => ({
  id: `t${number}`,
  number,
  title: `Ticket ${number}`,
  description: null,
  type: 'task',
  priority: 'medium',
  storyPoints: null,
  resolution: null,
  column: COLUMNS[0],
  sprint: null,
  assignee: null,
  creator: null,
  parent: null,
  labels: [],
  ...over,
})
const TICKETS = [
  ticket(1, { labels: [LABELS[0], LABELS[1]], sprint: SPRINTS[2], column: COLUMNS[3] }),
  ticket(2, { labels: [LABELS[0]], sprint: SPRINTS[0] }),
]

interface Sent {
  method: string
  path: string
  body: Record<string, unknown> | undefined
}
let sent: Sent[]
const writes = () => sent.filter((request) => request.method !== 'GET')

beforeEach(() => {
  sent = []
  vi.stubEnv('PUNT_API_KEY', `mcp_${'a'.repeat(64)}`)
  vi.stubEnv('PUNT_API_URL', 'http://punt.test')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const { pathname } = new URL(url)
      const method = init.method ?? 'GET'
      const body = init.body ? JSON.parse(init.body as string) : undefined
      sent.push({ method, path: pathname, body })
      const answer = (data: unknown) =>
        new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } })
      const [, , , , kind, id] = pathname.split('/')
      if (method === 'GET' && !id) {
        if (kind === 'sprints') return answer(SPRINTS)
        if (kind === 'columns') return answer(COLUMNS)
        if (kind === 'labels') return answer(LABELS)
        if (kind === 'tickets') return answer(TICKETS)
      }
      if (kind === 'sprints') return answer({ ...SPRINTS.find((s) => s.id === id), budget: null })
      // The whole label as it is after the request, like the real route
      if (kind === 'labels') return answer({ ...LABELS.find((l) => l.id === id), ...body })
      if (kind === 'columns') return answer({ id })
      return answer(ticket(3))
    }),
  )
})

async function call(name: string, args: Record<string, unknown>) {
  const handler = tools.get(name)
  if (!handler) throw new Error(`no tool ${name}`)
  const result = await handler({ projectKey: 'P', ...args })
  return { text: result.content[0].text, isError: result.isError === true }
}

describe('sprint tools', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['update_sprint', { goal: 'x' }],
    ['start_sprint', {}],
    ['delete_sprint', { confirm: true }],
  ]

  it.each(cases)('%s acts on "Sprint 1", not on "Sprint 10"', async (tool, args) => {
    expect((await call(tool, { sprintName: 'sprint 1', ...args })).isError).toBe(false)
    expect(writes()).toHaveLength(1)
    expect(writes()[0].path).toMatch(/\/sprints\/s1(\/start)?$/)
  })

  it('get_sprint reads "Sprint 1"', async () => {
    expect((await call('get_sprint', { sprintName: 'Sprint 1' })).text).toContain('## Sprint 1\n')
  })

  it('complete_sprint looks at "Sprint 1", which is not active', async () => {
    const { text } = await call('complete_sprint', { sprintName: 'Sprint 1' })
    expect(text).toContain('"Sprint 1" is not active')
    expect(writes()).toEqual([])
  })

  it.each([...cases, ['get_sprint', {}], ['complete_sprint', {}]] as typeof cases)(
    '%s lists the candidates of a partial name',
    async (tool, args) => {
      const { text, isError } = await call(tool, { sprintName: 'Sprint', ...args })
      expect(isError).toBe(true)
      for (const { name } of SPRINTS) expect(text).toContain(name)
      expect(writes()).toEqual([])
    },
  )

  it('an empty name matches nothing', async () => {
    expect((await call('delete_sprint', { sprintName: '', confirm: true })).isError).toBe(true)
    expect(writes()).toEqual([])
  })
})

describe('column tools', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['rename_column', { newName: 'X' }],
    ['reorder_column', { position: 1 }],
    ['delete_column', { moveTicketsTo: 'Not Done' }],
  ]

  it.each(cases)('%s acts on "Done", not on "Not Done"', async (tool, args) => {
    expect((await call(tool, { columnName: 'done', ...args })).isError).toBe(false)
    expect(writes().map((request) => request.path)).toEqual(['/api/projects/P/columns/c-done'])
  })

  it.each(cases)('%s lists the candidates of a partial name', async (tool, args) => {
    const { text, isError } = await call(tool, { columnName: 'review', ...args })
    expect(isError).toBe(true)
    expect(text).toContain('Code Review (position 2), Design Review (position 3)')
    expect(writes()).toEqual([])
  })

  it('delete_column does not guess where the tickets go', async () => {
    const ambiguous = await call('delete_column', { columnName: 'Done', moveTicketsTo: 'review' })
    expect(ambiguous.text).toContain('Code Review (position 2), Design Review (position 3)')
    // "Done" is the deleted column, not a part of the name "Not Done"
    const itself = await call('delete_column', { columnName: 'Done', moveTicketsTo: 'done' })
    expect(itself.isError).toBe(true)
    expect(writes()).toEqual([])
  })
})

describe('label tools', () => {
  it('act on "ux", not on "UI/UX"', async () => {
    await call('update_label', { labelName: 'UX', color: '#abcdef' })
    await call('delete_label', { labelName: 'ux' })
    expect(writes()).toEqual([
      { method: 'PATCH', path: '/api/projects/P/labels/l-ux', body: { color: '#abcdef' } },
      { method: 'DELETE', path: '/api/projects/P/labels/l-ux', body: undefined },
    ])
    sent = []
    await call('add_label_to_ticket', { ticketKey: 'P-2', labelName: 'ux' })
    await call('remove_label_from_ticket', { ticketKey: 'P-1', labelName: 'ux' })
    expect(writes().map((request) => request.body)).toEqual([
      { labelIds: ['l-uiux', 'l-ux'] },
      { labelIds: ['l-uiux'] },
    ])
  })

  it('update_label changes the label in place, with one request', async () => {
    const { text } = await call('update_label', { labelName: 'ux', name: 'UX', color: '#abcdef' })
    expect(text).toBe('Updated label **"ux"** -> **"UX"** (#abcdef)')
    expect(writes()).toEqual([
      {
        method: 'PATCH',
        path: '/api/projects/P/labels/l-ux',
        body: { name: 'UX', color: '#abcdef' },
      },
    ])
  })

  it('update_label passes on why the server refused and sends nothing else', async () => {
    const answer = vi.mocked(fetch).getMockImplementation()
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const response = await answer?.(url, init)
      if (init?.method === 'GET' && response) return response
      const error = 'A label with this name already exists'
      return new Response(JSON.stringify({ error }), { status: 409 })
    })
    const { text, isError } = await call('update_label', { labelName: 'ux', name: 'backend' })
    expect(isError).toBe(true)
    expect(text).toContain('A label with this name already exists')
    expect(writes().map((request) => request.method)).toEqual(['PATCH'])
  })

  it('remove_label_from_ticket does not remove "UI/UX" for "ux" when the ticket has no "ux"', async () => {
    const { text } = await call('remove_label_from_ticket', { ticketKey: 'P-2', labelName: 'ux' })
    expect(text).toContain('does not have label "ux"')
    expect(writes()).toEqual([])
  })

  it.each([
    ['update_label', { color: '#abcdef' }],
    ['delete_label', {}],
    ['add_label_to_ticket', { ticketKey: 'P-2' }],
    ['remove_label_from_ticket', { ticketKey: 'P-1' }],
  ])('%s lists the candidates of a partial name', async (tool, args) => {
    const { text, isError } = await call(tool, { labelName: 'u', ...args })
    expect(isError).toBe(true)
    expect(text).toContain('Multiple labels match "u": UI/UX, ux.')
    expect(writes()).toEqual([])
  })

  it('still finds a label by an unambiguous part of its name', async () => {
    await call('delete_label', { labelName: 'back' })
    expect(writes()[0].path).toBe('/api/projects/P/labels/l-back')
  })
})

describe('ticket tools', () => {
  const named = { column: 'Done', sprint: 'Sprint 1', labels: ['ux', 'UX', 'back'] }

  it('create_ticket and update_ticket use the named column, sprint and labels', async () => {
    await call('create_ticket', { title: 'T', type: 'task', priority: 'low', ...named })
    await call('update_ticket', { key: 'P-2', resolution: 'Done', ...named })
    expect(writes()).toHaveLength(2)
    for (const { body } of writes()) {
      expect(body).toMatchObject({
        columnId: 'c-done',
        sprintId: 's1',
        labelIds: ['l-ux', 'l-back'],
      })
    }
  })

  it('move_ticket uses the named column and sprint', async () => {
    await call('move_ticket', { key: 'P-2', column: 'Done', sprint: 'Sprint 1' })
    expect(writes()[0].body).toEqual({ columnId: 'c-done', sprintId: 's1' })
  })

  it.each([
    ['create_ticket', { title: 'T', column: 'review' }, 'Code Review'],
    ['create_ticket', { title: 'T', sprint: 'Sprint' }, 'Sprint 10'],
    ['create_ticket', { title: 'T', labels: ['u'] }, 'UI/UX'],
    ['update_ticket', { key: 'P-2', column: 'review' }, 'Code Review'],
    ['update_ticket', { key: 'P-2', sprint: 'Sprint' }, 'Sprint 10'],
    ['update_ticket', { key: 'P-2', labels: ['u'] }, 'UI/UX'],
    ['move_ticket', { key: 'P-2', column: 'review' }, 'Code Review'],
    ['move_ticket', { key: 'P-2', sprint: 'Sprint' }, 'Sprint 10'],
  ])('%s %j lists the candidates', async (tool, args, candidate) => {
    const { text, isError } = await call(tool, args)
    expect(isError).toBe(true)
    expect(text).toContain(candidate)
    expect(writes()).toEqual([])
  })

  it('list_tickets filters by the named sprint, column and label', async () => {
    for (const filter of [
      { sprint: 'Sprint 1' },
      { sprint: '#1' },
      { column: 'done' },
      { label: 'ux' },
    ]) {
      const { text } = await call('list_tickets', { limit: 20, ...filter })
      expect(text).toContain('P-1')
      expect(text).not.toContain('P-2')
    }
    // A sprint without tickets is that sprint, not the ones with similar names
    const partial = await call('list_tickets', { limit: 20, sprint: 'Sprint' })
    expect(partial.text).toContain('matches Sprint 10, Sprint 11, Sprint 1')
    expect(partial.text).toContain('Total: 2 ticket(s)')
  })
})

describe('people', () => {
  it('an empty name is not the only member of a project', () => {
    const member = { id: 'm', userId: 'u', user: { name: 'Ada', username: 'ada' } }
    expect(findMember([member] as never, ' ').error).toBeDefined()
  })
})

describe('the source of the tools', () => {
  it('looks no column, sprint or label up by hand', () => {
    const directory = path.resolve(__dirname, '../../../mcp/src/tools')
    for (const file of ['columns.ts', 'labels.ts', 'sprints.ts', 'tickets.ts']) {
      expect(readdirSync(directory)).toContain(file)
      const source = readFileSync(path.join(directory, file), 'utf8')
      expect(source.match(/\b(c|col|s|sp|l|label)\.name\.toLowerCase\(\)/g), file).toBeNull()
    }
  })
})
