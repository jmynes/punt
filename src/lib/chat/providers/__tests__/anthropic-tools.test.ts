/**
 * The Anthropic provider's tool loop, with the model replaced by a script.
 *
 * When the model asks for a tool, the provider runs it for the user who is
 * chatting, with the agent the chat request was authenticated as (so the
 * tool's writes are attributed like any other write of that agent), and
 * reports the result to the client and back to the model.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const model = vi.hoisted(() => ({ create: vi.fn() }))

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create: model.create }
  },
}))
vi.mock('@/lib/db', () => ({
  db: { user: { findUnique: vi.fn(async () => ({ anthropicApiKey: 'sk-test' })) } },
}))
vi.mock('@/lib/chat/executor', () => ({
  executeTool: vi.fn(async () => ({ success: true, result: 'Created ticket TEST-1: Hello' })),
}))

import { executeTool } from '@/lib/chat/executor'
import { AnthropicProvider } from '../anthropic'
import type { StreamEvent } from '../types'

const toolCall = {
  content: [
    {
      type: 'tool_use',
      id: 'call-1',
      name: 'create_ticket',
      input: { projectKey: 'TEST', title: 'Hello' },
    },
  ],
  stop_reason: 'tool_use',
}
const lastWord = { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' }

async function chat(agent?: { agentId: string; agentName: string }) {
  const events: StreamEvent[] = []
  await new AnthropicProvider().sendMessage({
    messages: [{ role: 'user', content: 'Create a ticket' }],
    userId: 'user-1',
    agent,
    systemPrompt: 'You are a ticket assistant',
    onEvent: (event) => events.push(event),
  })
  return events
}

beforeEach(() => {
  vi.clearAllMocks()
  model.create.mockResolvedValueOnce(toolCall).mockResolvedValueOnce(lastWord)
})

describe('AnthropicProvider: tool calls', () => {
  it('runs the tool for the chatting user and reports what it did', async () => {
    const events = await chat()

    expect(executeTool).toHaveBeenCalledTimes(1)
    expect(executeTool).toHaveBeenCalledWith(
      'create_ticket',
      { projectKey: 'TEST', title: 'Hello' },
      'user-1',
      undefined,
    )
    expect(events.map((event) => event.type)).toEqual(['tool_start', 'tool_end', 'text', 'done'])
    expect(events[1]).toMatchObject({
      name: 'create_ticket',
      success: true,
      result: 'Created ticket TEST-1: Hello',
    })
    // The model gets the result to continue with
    expect(model.create.mock.calls[1][0].messages.at(-1)).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'call-1', content: 'Created ticket TEST-1: Hello' },
      ],
    })
  })

  it('passes on the agent the chat request was authenticated as', async () => {
    const agent = { agentId: 'agent-1', agentName: 'Claude' }

    await chat(agent)

    expect(executeTool).toHaveBeenCalledWith('create_ticket', expect.anything(), 'user-1', agent)
  })
})
