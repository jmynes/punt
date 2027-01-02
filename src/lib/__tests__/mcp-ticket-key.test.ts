/**
 * One parser reads the ticket keys given to the MCP tools, and it accepts the
 * project keys the app accepts: `key` of `createProjectSchema` in
 * src/app/api/projects/route.ts, any 1 to 10 characters (PUNT-498).
 */

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerAttachmentTools } from '../../../mcp/src/tools/attachments'
import { registerLabelTools } from '../../../mcp/src/tools/labels'
import { registerTicketTools } from '../../../mcp/src/tools/tickets'
import { parseTicketKey } from '../../../mcp/src/utils'

type ToolResult = { content: Array<{ text: string }>; isError?: boolean }
type Handler = (args: Record<string, unknown>) => Promise<ToolResult>

const tools = new Map<string, { schema: Record<string, unknown>; handler: Handler }>()
const server = {
  tool: (name: string, _description: string, schema: Record<string, unknown>, handler: Handler) => {
    tools.set(name, { schema, handler })
  },
}
registerAttachmentTools(server as never)
registerLabelTools(server as never)
registerTicketTools(server as never)

describe('parseTicketKey', () => {
  it.each([
    ['PUNT-2', 'PUNT', 2],
    ['punt-2', 'PUNT', 2],
    ['AB2-15', 'AB2', 15],
    ['2B-1', '2B', 1],
    ['42-7', '42', 7],
    ['A-1', 'A', 1],
    ['ABCDEFGH10-1', 'ABCDEFGH10', 1],
    ['MY-APP-3', 'MY-APP', 3],
    ['V-2-3', 'V-2', 3],
    ['C#-4', 'C#', 4],
    ['A B-5', 'A B', 5],
    ['ÄÖ-6', 'ÄÖ', 6],
  ])('%s', (key, projectKey, number) => {
    expect(parseTicketKey(key)).toEqual({ projectKey, number })
  })

  it.each(['', 'PUNT', 'PUNT-', '-5', '15', 'PUNT-x', 'PUNT-1a', 'PUNT 1', 'ABCDEFGHIJK-1'])(
    'refuses %j',
    (key) => {
      expect(parseTicketKey(key)).toBeNull()
    },
  )
})

describe('tools that take a ticket key', () => {
  let urls: string[]

  beforeEach(() => {
    urls = []
    vi.stubEnv('PUNT_API_KEY', `mcp_${'a'.repeat(64)}`)
    vi.stubEnv('PUNT_API_URL', 'http://punt.test')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(url)
        return new Response(JSON.stringify({ error: 'the API was asked' }), { status: 404 })
      }),
    )
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  /** Every parameter that holds a ticket key, from the tools' own schemas. */
  const parameters = [...tools].flatMap(([tool, { schema }]) =>
    Object.entries(schema)
      .filter(([, type]) =>
        /ticket key/i.test((type as { description?: string }).description ?? ''),
      )
      .map(([parameter]) => [tool, parameter] as const),
  )

  it('are found', () => {
    expect(parameters.length).toBeGreaterThanOrEqual(21)
    expect(parameters).toContainEqual(['add_label_to_ticket', 'ticketKey'])
    expect(parameters).toContainEqual(['list_attachments', 'ticketKey'])
  })

  it.each(parameters)('%s accepts a key with digits as %s', async (tool, parameter) => {
    const result = await tools.get(tool)?.handler({
      projectKey: 'AB2',
      key: 'AB2-1',
      fromKey: 'AB2-1',
      toKey: 'AB2-2',
      targetProject: 'OTHER',
      labelName: 'x',
      title: 'x',
      content: 'eA==',
      filename: 'x.txt',
      contentType: 'text/plain',
      confirm: true,
      limit: 20,
      [parameter]: 'AB2-15',
    })
    expect(result?.content[0].text).not.toMatch(/invalid/i)
    // A key that is refused never gets as far as a request. add_attachment
    // reads the upload settings first, every other tool asks for the project.
    expect(urls[0]).toMatch(
      tool === 'add_attachment' ? /\/api\/upload$/ : /^http:\/\/punt\.test\/api\/projects\/AB2\//,
    )
  })

  it('address a project whose key has a special meaning in a URL', async () => {
    await tools.get('list_attachments')?.handler({ ticketKey: 'C#/?-4' })
    expect(urls[0]).toMatch(/^http:\/\/punt\.test\/api\/projects\/C%23%2F%3F\/tickets/)
  })
})

describe('the source of the MCP server', () => {
  const root = path.resolve(__dirname, '../../../mcp/src')
  const sources = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => [file, readFileSync(path.join(root, file), 'utf8')] as const)

  it('takes no ticket key apart outside parseTicketKey', () => {
    for (const [file, source] of sources) {
      if (file !== 'utils.ts') expect(source, file).not.toMatch(/-\(\\d\+\)|split\('-'\)/)
    }
  })

  it('puts no project key into a URL as it is', () => {
    for (const [file, source] of sources) {
      expect(source, file).not.toMatch(/projects\/\$\{(?!encodeURIComponent\()/)
    }
  })
})
