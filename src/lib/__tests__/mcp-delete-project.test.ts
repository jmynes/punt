/**
 * The MCP `delete_project` tool passes the user's password confirmation on to
 * the API (PUNT-469).
 *
 * DELETE /api/projects/[key] needs the password of the account (and a code,
 * with two-factor authentication). The tool used to send neither, so it could
 * only ever be answered "Password is required".
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerProjectTools } from '../../../mcp/src/tools/projects'

type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean }
type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResult>

interface RegisteredTool {
  description: string
  schema: Record<string, { isOptional: () => boolean; description?: string }>
  handler: ToolHandler
}

function registeredTools(): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>()
  const server = {
    tool: (
      name: string,
      description: string,
      schema: RegisteredTool['schema'],
      handler: ToolHandler,
    ) => {
      tools.set(name, { description, schema, handler })
    },
  }
  registerProjectTools(server as never)
  return tools
}

interface SentRequest {
  method: string
  url: string
  headers: Record<string, string>
  body: unknown
}

let sent: SentRequest[]
/** What the API answers to the DELETE; the GET before it always finds the project. */
let deleteAnswer: { status: number; body: unknown }

beforeEach(() => {
  sent = []
  deleteAnswer = { status: 200, body: { success: true } }
  vi.stubEnv('PUNT_API_KEY', `mcp_${'a'.repeat(64)}`)
  vi.stubEnv('PUNT_API_URL', 'http://punt.test')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const method = init.method ?? 'GET'
      sent.push({
        method,
        url,
        headers: init.headers as Record<string, string>,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      })
      if (method === 'DELETE') {
        return new Response(JSON.stringify(deleteAnswer.body), { status: deleteAnswer.status })
      }
      return new Response(
        JSON.stringify({ id: 'p1', key: 'DEMO', name: 'Demo *project*', _count: { tickets: 3 } }),
        { status: 200 },
      )
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const deletion = () => sent.find((request) => request.method === 'DELETE')

describe('MCP delete_project', () => {
  it('has an optional confirmPassword argument, and says the user must be asked for it', () => {
    const tool = registeredTools().get('delete_project')

    expect(tool).toBeDefined()
    expect(Object.keys(tool?.schema ?? {})).toEqual([
      'key',
      'confirm',
      'confirmPassword',
      'totpCode',
      'isRecoveryCode',
    ])
    expect(tool?.schema.confirmPassword.isOptional()).toBe(true)
    expect(tool?.schema.confirmPassword.description).toMatch(/Ask the user/)
    expect(tool?.description).toMatch(/Ask the user for their PUNT password/)
    expect(tool?.description).toMatch(/API key alone cannot confirm/)
  })

  it('sends the password and the code to the API, authenticated with the API key', async () => {
    const tool = registeredTools().get('delete_project')

    const result = await tool?.handler({
      key: 'DEMO',
      confirm: true,
      confirmPassword: 'the-users-password',
      totpCode: '123456',
    })

    expect(deletion()).toMatchObject({
      url: 'http://punt.test/api/projects/DEMO',
      body: { confirmPassword: 'the-users-password', totpCode: '123456' },
    })
    expect(deletion()?.headers['X-MCP-API-Key']).toBe(`mcp_${'a'.repeat(64)}`)
    expect(result?.isError).toBeFalsy()
    expect(result?.content[0].text).toBe(
      'Deleted project **DEMO**: Demo \\*project\\* (3 tickets removed)',
    )
    // The password is not echoed back into the conversation
    expect(JSON.stringify(result)).not.toContain('the-users-password')
  })

  it('passes a recovery code on as one', async () => {
    await registeredTools().get('delete_project')?.handler({
      key: 'DEMO',
      confirm: true,
      confirmPassword: 'pw',
      totpCode: 'ABCDE-12345',
      isRecoveryCode: true,
    })

    expect(deletion()?.body).toEqual({
      confirmPassword: 'pw',
      totpCode: 'ABCDE-12345',
      isRecoveryCode: true,
    })
  })

  it('returns the API’s message, and what to do, when no password is given', async () => {
    deleteAnswer = {
      status: 400,
      body: { error: 'Password is required to confirm this action', reauthRequired: true },
    }

    const result = await registeredTools()
      .get('delete_project')
      ?.handler({ key: 'DEMO', confirm: true })

    // The request is still made, with a body the server can read
    expect(deletion()?.body).toEqual({})
    expect(result?.isError).toBe(true)
    expect(result?.content[0].text).toContain('Password is required to confirm this action')
    expect(result?.content[0].text).toContain('ask the user for it and pass it as confirmPassword')
  })

  it.each([
    { status: 401, body: { error: 'Invalid password' }, message: 'Invalid password' },
    {
      status: 401,
      body: { error: '2FA code required', requires2fa: true },
      message: '2FA code required',
    },
    {
      status: 429,
      body: { error: 'Too many requests. Please try again in 15 minutes.' },
      message: 'Too many requests. Please try again in 15 minutes.',
    },
  ])('returns the API’s message when it answers "$message"', async ({ status, body, message }) => {
    deleteAnswer = { status, body }

    const result = await registeredTools()
      .get('delete_project')
      ?.handler({ key: 'DEMO', confirm: true, confirmPassword: 'wrong' })

    expect(result?.isError).toBe(true)
    expect(result?.content[0].text).toContain(message)
    expect(result?.content[0].text).not.toContain('wrong')
  })

  it('deletes nothing without confirm: true', async () => {
    const result = await registeredTools()
      .get('delete_project')
      ?.handler({ key: 'DEMO', confirm: false, confirmPassword: 'pw' })

    expect(sent).toEqual([])
    expect(result?.isError).toBe(true)
  })
})
