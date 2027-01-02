/** What the chat shows of a run of the Claude CLI; the run itself is mocked. */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { encryptSession } from '@/lib/chat/encryption'

const runClaudeCli = vi.hoisted(() => vi.fn())
vi.mock('../claude-cli-process', () => ({ runClaudeCli }))
const state = vi.hoisted(() => ({ enabled: true, session: '' }))
vi.mock('@/lib/system-settings', () => ({ isClaudeCliChatEnabled: async () => state.enabled }))
vi.mock('@/lib/db', () => ({
  db: {
    user: {
      findUnique: async () => ({ claudeSessionEncrypted: state.session, mcpApiKeyEncrypted: null }),
    },
  },
}))

import { ClaudeCliProvider } from '../claude-cli'
import type { StreamEvent } from '../types'

async function send() {
  const events: StreamEvent[] = []
  await new ClaudeCliProvider().sendMessage({
    messages: [{ role: 'user', content: 'Hello' }],
    userId: 'user',
    systemPrompt: 'System',
    onEvent: (event) => events.push(event),
  })
  return events
}

const assistant = (...content: object[]) => ({ type: 'assistant', message: { content } })
const call = (id: string, name: string) => ({ type: 'tool_use', id, name, input: {} })
const result = (id: string, isError?: boolean) => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError }] },
})

beforeEach(() => {
  state.enabled = true
  state.session = encryptSession('{"accessToken":"token"}')
  runClaudeCli.mockReset().mockResolvedValue(null)
})

describe('ClaudeCliProvider', () => {
  it('shows a refused or failed tool call as failed', async () => {
    runClaudeCli.mockImplementation(async ({ onOutput }) => {
      onOutput(assistant(call('1', 'mcp__punt__get_ticket'), call('2', 'Bash')))
      onOutput(result('2', true))
      onOutput(result('1'))
      onOutput(assistant({ type: 'text', text: 'Done' }))
      return null
    })
    expect((await send()).slice(2)).toEqual([
      { type: 'tool_end', name: 'Bash', success: false },
      { type: 'tool_end', name: 'mcp__punt__get_ticket', success: true },
      { type: 'text', content: 'Done' },
      { type: 'done' },
    ])
  })

  it('passes on why a run failed', async () => {
    runClaudeCli.mockResolvedValue('The Claude CLI is not installed on this server.')
    expect(await send()).toEqual([
      { type: 'error', error: 'The Claude CLI is not installed on this server.' },
      { type: 'done' },
    ])
  })

  it('runs nothing while the provider is switched off', async () => {
    state.enabled = false
    expect(await send()).toEqual([
      { type: 'error', error: expect.stringContaining('switched off on this server') },
    ])
    expect(runClaudeCli).not.toHaveBeenCalled()
  })
})
