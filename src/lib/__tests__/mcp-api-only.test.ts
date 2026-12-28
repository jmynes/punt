/**
 * The MCP server talks to PUNT through its API, with the configured key, and
 * through nothing else.
 *
 * A tool that reads the database itself answers whoever runs it without the
 * server's checks (any project's columns, for a key that is not a member's),
 * and does not work at all against a PUNT on another machine. A lookup that
 * needs an admin-only endpoint fails for everybody else's key.
 *
 * The tools are registered on a stand-in server and called as an MCP client
 * would call them; `fetch` is the only thing replaced.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as apiClient from '../../../mcp/src/api-client'
import { registerColumnTools } from '../../../mcp/src/tools/columns'
import { registerTicketTools } from '../../../mcp/src/tools/tickets'
import { registerWhoamiTools } from '../../../mcp/src/tools/whoami'

const MCP_SRC = join(process.cwd(), 'mcp', 'src')
const API = 'http://punt.test'

type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean }
type Tool = (args: Record<string, unknown>) => Promise<ToolResult>

/** The tools a `register...Tools` function adds, by name. */
function toolsOf(register: (server: never) => void): Record<string, Tool> {
  const tools: Record<string, Tool> = {}
  const server = {
    tool: (name: string, ...rest: unknown[]) => {
      tools[name] = rest[rest.length - 1] as Tool
    },
  }
  register(server as never)
  return tools
}

interface Sent {
  method: string
  path: string
  key: string | null
  body: unknown
}

let sent: Sent[]
/** What the PUNT server answers: `"METHOD /path"` to a status and a body. */
let answers: Record<string, { status?: number; body: unknown }>

beforeEach(() => {
  sent = []
  answers = {}
  vi.stubEnv('PUNT_API_KEY', 'test-key')
  vi.stubEnv('PUNT_API_URL', API)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET'
      const path = url.replace(API, '')
      sent.push({
        method,
        path,
        key: (init.headers as Record<string, string>)?.['X-MCP-API-Key'] ?? null,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      })
      const answer = answers[`${method} ${path}`] ?? { status: 404, body: { error: 'Not found' } }
      return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 })
    }),
  )
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const text = (result: ToolResult) => result.content.map((c) => c.text).join('\n')
const paths = () => sent.map((request) => `${request.method} ${request.path}`)

const FORBIDDEN = { status: 403, body: { error: 'Forbidden' } }

const column = (id: string, name: string, order: number) => ({ id, name, order })
const ticket = (number: number, columnId: string) => ({
  id: `t${number}`,
  number,
  title: `Ticket ${number}`,
  description: null,
  type: 'task',
  priority: 'medium',
  column: { id: columnId, name: columnId },
  sprint: null,
  assignee: null,
  creator: null,
  parent: null,
  labels: [],
})
const member = (id: string, username: string, name: string) => ({
  id: `m-${id}`,
  userId: id,
  // No email address: the key is not a system admin's
  user: { id, username, name },
  role: { id: 'r-member', name: 'Member' },
})

describe('the MCP source', () => {
  const sources = readdirSync(MCP_SRC, { recursive: true, encoding: 'utf8' }).filter((file) =>
    file.endsWith('.ts'),
  )

  it('has no database client of its own', () => {
    expect(existsSync(join(MCP_SRC, 'db.ts'))).toBe(false)
  })

  it.each(sources)('%s imports nothing that reaches the database', (file) => {
    const imports = readFileSync(join(MCP_SRC, file), 'utf8')
      .split('\n')
      .filter((line) => /^\s*(import|export)\b.*\bfrom\b|^\s*import\s+['"]|\bimport\(/.test(line))

    for (const line of imports) {
      expect(line).not.toMatch(/prisma|['"][^'"]*\/db(\.js)?['"]|@\/lib\/db|['"]pg['"]/i)
    }
  })

  it('has no list of roles that is made up instead of asked for', () => {
    // `listRoles` answered Owner/Admin/Member with invented ids for every project
    expect(Object.keys(apiClient)).not.toContain('listRoles')
    expect(Object.keys(apiClient)).toContain('listProjectRoles')
  })
})

describe('list_columns', () => {
  const { list_columns } = toolsOf(registerColumnTools)

  it('shows the columns and ticket counts the API returns for this key', async () => {
    answers['GET /api/projects/PUNT'] = { body: { id: 'p1', key: 'PUNT', name: 'Punt *board*' } }
    answers['GET /api/projects/PUNT/columns'] = {
      body: [column('c1', 'To Do', 0), column('c2', 'Done', 1), column('c3', 'Empty', 2)],
    }
    answers['GET /api/projects/PUNT/tickets'] = {
      body: [ticket(1, 'c1'), ticket(2, 'c1'), ticket(3, 'c2')],
    }

    const result = await list_columns({ projectKey: 'punt' })

    expect(result.isError).toBeFalsy()
    const lines = text(result).split('\n')
    expect(lines[0]).toContain('Columns in PUNT')
    expect(lines).toContain('| 1 | To Do | 2 |')
    expect(lines).toContain('| 2 | Done | 1 |')
    expect(lines).toContain('| 3 | Empty | 0 |')
    expect(text(result)).toContain('Total: 3 column(s)')
    expect(sent.every((request) => request.key === 'test-key')).toBe(true)
  })

  it('shows nothing of a project the key may not see', async () => {
    // The server's answer to a key that is not a member's
    answers['GET /api/projects/SECRET'] = { status: 404, body: { error: 'Project not found' } }
    answers['GET /api/projects/SECRET/columns'] = {
      status: 404,
      body: { error: 'Project not found' },
    }
    answers['GET /api/projects/SECRET/tickets'] = {
      status: 404,
      body: { error: 'Project not found' },
    }

    const result = await list_columns({ projectKey: 'SECRET' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('Project not found')
    expect(sent.length).toBeGreaterThan(0)
  })
})

describe('whoami', () => {
  const { whoami } = toolsOf(registerWhoamiTools)

  it('lists the memberships of an ordinary key from the projects the API returns', async () => {
    answers['GET /api/me'] = {
      body: { id: 'u1', name: 'Grace Hopper', email: null, avatar: null, isSystemAdmin: false },
    }
    answers['GET /api/projects'] = {
      body: [
        { id: 'p1', key: 'ALPHA', name: 'Alpha', role: 'Owner' },
        { id: 'p2', key: 'BETA', name: 'Beta', role: 'Triage lead' },
      ],
    }
    answers['GET /api/admin/users'] = FORBIDDEN

    const result = await whoami({})

    expect(result.isError).toBeFalsy()
    const lines = text(result).split('\n')
    expect(lines).toContain('| Alpha | ALPHA | Owner |')
    expect(lines).toContain('| Beta | BETA | Triage lead |')
    expect(text(result)).toContain('Total: 2 project(s)')
    expect(paths()).not.toContain('GET /api/admin/users')
  })

  it("lists a system admin's own memberships, not every project they can open", async () => {
    answers['GET /api/me'] = {
      body: {
        id: 'u9',
        name: 'Root',
        email: 'root@example.com',
        avatar: null,
        isSystemAdmin: true,
      },
    }
    // Every project, each with the role "admin": access, not membership
    answers['GET /api/projects'] = {
      body: [
        { id: 'p1', key: 'ALPHA', name: 'Alpha', role: 'admin' },
        { id: 'p2', key: 'BETA', name: 'Beta', role: 'admin' },
      ],
    }
    answers['GET /api/admin/users'] = {
      body: [
        { id: 'u1', username: 'grace', name: 'Grace Hopper', email: null, isSystemAdmin: false },
        { id: 'u9', username: 'root', name: 'Root', email: null, isSystemAdmin: true },
      ],
    }
    answers['GET /api/users/root'] = {
      body: {
        id: 'u9',
        username: 'root',
        projects: [{ role: { name: 'Owner' }, project: { key: 'BETA', name: 'Beta' } }],
      },
    }

    const result = await whoami({})

    expect(result.isError).toBeFalsy()
    const lines = text(result).split('\n')
    expect(lines).toContain('| Beta | BETA | Owner |')
    expect(text(result)).not.toContain('ALPHA')
    expect(text(result)).toContain('Total: 1 project(s)')
  })

  it('says so when it has no memberships', async () => {
    answers['GET /api/me'] = {
      body: { id: 'u1', name: 'New', email: null, avatar: null, isSystemAdmin: false },
    }
    answers['GET /api/projects'] = { body: [] }

    expect(text(await whoami({}))).toContain('**Projects:** None')
  })
})

describe('naming a person on a ticket with a key that is not a system admin’s', () => {
  const { create_ticket, update_ticket } = toolsOf(registerTicketTools)

  beforeEach(() => {
    // The list of every account is for system admins
    answers['GET /api/admin/users'] = FORBIDDEN
    answers['GET /api/projects/PUNT/columns'] = { body: [column('c1', 'To Do', 0)] }
    answers['GET /api/projects/PUNT/members'] = {
      body: [member('u1', 'ghopper', 'Grace Hopper'), member('u2', 'ada', 'Ada Lovelace')],
    }
    answers['GET /api/projects/PUNT/tickets'] = { body: [ticket(7, 'c1')] }
    answers['POST /api/projects/PUNT/tickets'] = { status: 201, body: ticket(8, 'c1') }
    answers['PATCH /api/projects/PUNT/tickets/t7'] = { body: ticket(7, 'c1') }
  })

  const bodyOf = (request: string) =>
    sent.find((r) => `${r.method} ${r.path}` === request)?.body as Record<string, unknown>

  it('create_ticket finds the assignee and the reporter among the project’s members', async () => {
    const result = await create_ticket({
      projectKey: 'PUNT',
      title: 'New',
      type: 'task',
      priority: 'medium',
      assignee: 'grace',
      reporter: 'ada',
    })

    expect(result.isError, text(result)).toBeFalsy()
    expect(bodyOf('POST /api/projects/PUNT/tickets')).toMatchObject({
      assigneeId: 'u1',
      reporterId: 'u2',
    })
    expect(paths()).not.toContain('GET /api/admin/users')
  })

  it('update_ticket finds the assignee among the project’s members', async () => {
    const result = await update_ticket({ key: 'PUNT-7', assignee: 'Lovelace' })

    expect(result.isError, text(result)).toBeFalsy()
    expect(bodyOf('PATCH /api/projects/PUNT/tickets/t7')).toMatchObject({ assigneeId: 'u2' })
    expect(paths()).not.toContain('GET /api/admin/users')
  })

  it('names nobody outside the project', async () => {
    const result = await create_ticket({
      projectKey: 'PUNT',
      title: 'New',
      type: 'task',
      priority: 'medium',
      assignee: 'somebody-else',
    })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('No member of the project matches "somebody-else"')
    expect(paths()).not.toContain('POST /api/projects/PUNT/tickets')
  })
})
