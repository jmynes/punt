/**
 * The Anthropic provider against a local fake of the Messages API
 * (`fake-anthropic.ts`): the real SDK builds and sends every request, and the
 * fake refuses what the real model is documented to refuse.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The SDK refuses to run where there is a `window`, as in these tests
vi.mock('@anthropic-ai/sdk', async (importOriginal) => {
  const { default: Anthropic } = await importOriginal<typeof import('@anthropic-ai/sdk')>()
  return {
    default: class extends Anthropic {
      constructor(options: ConstructorParameters<typeof Anthropic>[0]) {
        super({ ...options, dangerouslyAllowBrowser: true })
      }
    },
  }
})
const account = vi.hoisted(() => ({ anthropicApiKey: null as string | null }))
vi.mock('@/lib/db', () => ({
  db: { user: { findUnique: vi.fn(async () => account) } },
}))
vi.mock('@/lib/chat/executor', () => ({
  executeTool: vi.fn(async () => ({ success: true, result: 'Created ticket TEST-1: Hello' })),
}))

import { executeTool } from '@/lib/chat/executor'
import { AnthropicProvider, CHAT_MODEL, MAX_MODEL_REQUESTS } from '../anthropic'
import type { ChatMessage, StreamEvent } from '../types'
import { FAKE_KEY, type FakeAnthropic, type FakeReply, startFakeAnthropic } from './fake-anthropic'

const text = (value: string) => ({ type: 'text', text: value })
const toolUse = (id: string, name = 'create_ticket') => ({
  type: 'tool_use',
  id,
  name,
  input: { projectKey: 'TEST', title: 'Hello' },
})

let api: FakeAnthropic | undefined

/** Chat with a model that gives these answers in turn (the last one repeats). */
async function chat(
  replies: FakeReply[],
  {
    messages = [{ role: 'user', content: 'Create a ticket' }] as ChatMessage[],
    agent = undefined as { agentId: string; agentName: string } | undefined,
  } = {},
) {
  api = await startFakeAnthropic((_, turn) => replies[Math.min(turn, replies.length - 1)])
  vi.stubEnv('ANTHROPIC_BASE_URL', api.url)
  const events: StreamEvent[] = []
  await new AnthropicProvider().sendMessage({
    messages,
    userId: 'user-1',
    agent,
    systemPrompt: 'You are a ticket assistant',
    onEvent: (event) => events.push(event),
  })
  return {
    events,
    types: events.map((event) => event.type),
    error: events.find((event) => event.type === 'error')?.error,
    shown: events.map((event) => event.content ?? '').join(''),
  }
}

beforeEach(() => {
  account.anthropicApiKey = FAKE_KEY
  vi.mocked(executeTool).mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await api?.close()
  api = undefined
})

describe('the request', () => {
  it('asks a current model, with an explicit effort and room to think', async () => {
    const { types, shown } = await chat([{ content: [text('Hi')], stop_reason: 'end_turn' }])

    expect(types).toEqual(['text', 'done'])
    expect(shown).toBe('Hi')
    expect(CHAT_MODEL).toBe('claude-sonnet-5-6')
    expect(api?.requests).toHaveLength(1)
    expect(api?.requests[0].body).toMatchObject({
      model: CHAT_MODEL,
      max_tokens: 16_000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
      fallbacks: 'default',
    })
  })
})

describe('the conversation so far', () => {
  const ok: FakeReply[] = [{ content: [text('Sure')], stop_reason: 'end_turn' }]

  it('is sent as it was', async () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi' },
      { role: 'user', content: 'And now?' },
    ]
    expect((await chat(ok, { messages })).types).toEqual(['text', 'done'])
    expect(api?.requests[0].body.messages).toEqual(messages)
  })

  it('leaves out answers without text (stopped, or only tool calls) and a help text at the start', async () => {
    const { types } = await chat(ok, {
      messages: [
        { role: 'assistant', content: 'Available commands: /help' },
        { role: 'user', content: 'Create a ticket' },
        { role: 'assistant', content: '' },
        { role: 'user', content: 'Are you there?' },
      ],
    })
    expect(types).toEqual(['text', 'done'])
    expect(api?.requests[0].body.messages).toEqual([
      { role: 'user', content: 'Create a ticket' },
      { role: 'user', content: 'Are you there?' },
    ])
  })

  it('without a question at the end is not sent at all', async () => {
    const { error } = await chat(ok, {
      messages: [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi' },
      ],
    })
    expect(error).toMatch(/no message/i)
    expect(api?.requests).toHaveLength(0)
  })
})

describe('tool calls', () => {
  const round: FakeReply[] = [
    { content: [toolUse('call-1')], stop_reason: 'tool_use' },
    { content: [text('Done.')], stop_reason: 'end_turn' },
  ]

  it('runs the tool for the chatting user and reports what it did', async () => {
    const { events, types } = await chat(round)

    expect(executeTool).toHaveBeenCalledTimes(1)
    expect(executeTool).toHaveBeenCalledWith(
      'create_ticket',
      { projectKey: 'TEST', title: 'Hello' },
      'user-1',
      undefined,
    )
    expect(types).toEqual(['tool_start', 'tool_end', 'text', 'done'])
    expect(events[1]).toMatchObject({
      name: 'create_ticket',
      success: true,
      result: 'Created ticket TEST-1: Hello',
    })
  })

  it('sends the whole answer back unchanged, thinking included, and all results in one message', async () => {
    const { types } = await chat([
      {
        content: [text('Two at once.'), toolUse('call-1'), toolUse('call-2')],
        stop_reason: 'tool_use',
      },
      { content: [toolUse('call-3')], stop_reason: 'tool_use' },
      round[1],
    ])

    expect(types.at(-1)).toBe('done')
    const sent = api?.requests.at(-1)?.body.messages
    expect(sent.map((m: ChatMessage) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
    ])
    expect(sent[1].content.map((b: { type: string }) => b.type)).toEqual([
      'thinking',
      'text',
      'tool_use',
      'tool_use',
    ])
    expect(sent[2].content).toEqual(
      ['call-1', 'call-2'].map((id) => ({
        type: 'tool_result',
        tool_use_id: id,
        content: 'Created ticket TEST-1: Hello',
        is_error: false,
      })),
    )
  })

  it('tells the model when a tool failed', async () => {
    vi.mocked(executeTool).mockResolvedValueOnce({ success: false, result: 'No such project' })
    await chat(round)
    expect(api?.requests[1].body.messages.at(-1).content[0]).toMatchObject({
      content: 'No such project',
      is_error: true,
    })
  })

  it('passes on the agent the chat request was authenticated as', async () => {
    const agent = { agentId: 'agent-1', agentName: 'Claude' }
    await chat(round, { agent })
    expect(executeTool).toHaveBeenCalledWith('create_ticket', expect.anything(), 'user-1', agent)
  })

  it('stops a model that never stops calling tools', async () => {
    const { types, error } = await chat([{ content: [toolUse('call-1')], stop_reason: 'tool_use' }])
    expect(api?.requests).toHaveLength(MAX_MODEL_REQUESTS)
    expect(types.at(-1)).toBe('error')
    expect(error).toMatch(/too many steps/i)
  })
})

describe('an answer that did not end normally', () => {
  // Each answer carries a tool call that must not run
  it.each([
    ['refusal', /declined/i, false],
    ['max_tokens', /cut off/i, true],
    ['model_context_window_exceeded', /too long/i, true],
    ['schema_enforcement_failed', /unusable/i, false],
    ['pause_turn', /unexpectedly/i, false],
    ['something_new', /unexpectedly/i, false],
  ])('%s: says so and runs no tool', async (stop_reason, message, showsText) => {
    const { types, error, shown } = await chat([
      { content: [text('Partial answer'), toolUse('call-1')], stop_reason },
    ])
    expect(error).toMatch(message)
    expect(shown).toBe(showsText ? 'Partial answer' : '')
    expect(types).not.toContain('tool_start')
    expect(types).not.toContain('done')
    expect(executeTool).not.toHaveBeenCalled()
    expect(api?.requests).toHaveLength(1)
  })

  it('a refusal before any output: no content at all', async () => {
    const { types, error } = await chat([
      {
        content: [],
        stop_reason: 'refusal',
        stop_details: { type: 'refusal', category: 'cyber', explanation: 'internal wording' },
      },
    ])
    expect(types).toEqual(['error'])
    expect(error).not.toContain('internal wording')
  })

  it('says that earlier steps of the same answer were carried out', async () => {
    const { error } = await chat([
      { content: [toolUse('call-1')], stop_reason: 'tool_use' },
      { content: [], stop_reason: 'refusal' },
    ])
    expect(executeTool).toHaveBeenCalledTimes(1)
    expect(error).toMatch(/already carried out/i)
  })

  it('an answer without any text is not shown as an empty success', async () => {
    const { types } = await chat([{ content: [], stop_reason: 'end_turn' }])
    expect(types).toEqual(['error'])
  })
})

describe('a failed request', () => {
  const failure = (status: number, type: string, errorCode?: string): FakeReply => ({
    status,
    type,
    errorCode,
    message: 'raw server text',
  })

  it.each([
    ['no credit', failure(402, 'billing_error'), /credit|billing/i],
    ['forbidden', failure(403, 'permission_error'), /not allowed/i],
    ['unknown model', failure(404, 'not_found_error'), /claude-sonnet-5-6/],
    ['bad request or spend limit', failure(400, 'invalid_request_error'), /credit|spend limit/i],
    ['too large', failure(413, 'request_too_large'), /too long/i],
    ['rate limit', failure(429, 'rate_limit_error'), /rate limit/i],
    [
      'monthly spend cap',
      failure(429, 'rate_limit_error', 'enforced_spend_limit_reached'),
      /monthly spend/i,
    ],
    ['overloaded', failure(529, 'overloaded_error'), /overloaded/i],
    ['server error', failure(500, 'api_error'), /problem at Anthropic/i],
    ['network', 'drop' as const, /could not reach/i],
  ])('%s', async (_, reply, message) => {
    const { types, error } = await chat([reply])
    expect(types).toEqual(['error'])
    expect(error).toMatch(message)
    expect(error).not.toContain('raw server text')
  })

  it('a wrong key: names the settings page and never the key', async () => {
    account.anthropicApiKey = 'sk-ant-wrong-key'
    const { types, error } = await chat([{ content: [], stop_reason: 'end_turn' }])
    expect(types).toEqual(['error'])
    expect(error).toMatch(/key.*Profile > Claude Chat/i)
    expect(error).not.toContain('sk-ant-wrong-key')
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('sk-ant-wrong-key')
  })

  it('a failure of our own is not explained to the user in its own words', async () => {
    vi.mocked(executeTool).mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.0.0.5:5432'))
    const { error } = await chat([{ content: [toolUse('call-1')], stop_reason: 'tool_use' }])
    expect(error).toBeDefined()
    expect(error).not.toContain('ECONNREFUSED')
  })
})
