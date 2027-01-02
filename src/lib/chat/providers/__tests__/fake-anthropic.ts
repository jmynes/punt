/**
 * A local stand-in for `POST /v1/messages` of the Anthropic API, so the chat
 * can be tested without a key and without spending money.
 *
 * It answers with what a test scripts, records every request, and refuses what
 * claude-sonnet-5-6 refuses according to Anthropic's documentation: retired
 * model ids, switched-off or budgeted thinking, sampling parameters, forced
 * tool use, a conversation that ends with the assistant, empty text, tool
 * calls without results, and thinking blocks sent back after anything before
 * them was changed. It proves what the code sends and how it reacts, not what
 * the real service does.
 */

import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'

export const FAKE_KEY = 'sk-ant-test-key'
const MODELS = ['claude-sonnet-5-6']
const FALLBACK_BETA = 'server-side-fallback-2026-07-01'

// biome-ignore lint/suspicious/noExplicitAny: wire format, checked field by field
type Json = any

export interface RecordedRequest {
  path: string
  headers: IncomingMessage['headers']
  body: Json
}

/** What the model "says": content blocks without thinking signatures. */
export interface FakeAnswer {
  content: Json[]
  stop_reason: string
  stop_details?: Json
}

/** An HTTP failure. `drop` closes the connection without an answer. */
export interface FakeFailure {
  status: number
  type: string
  message: string
  errorCode?: string
}

export type FakeReply = FakeAnswer | FakeFailure | 'drop'

/** The signature binds a thinking block to everything sent before it. */
function sign(body: Json, messages: Json[], before: Json[]): string {
  return createHash('sha256')
    .update(JSON.stringify([body.system, body.tools, messages, before]))
    .digest('hex')
}

const textOf = (content: Json): Json[] =>
  typeof content === 'string' ? [{ type: 'text', text: content }] : content

/** The documented 400s and 404 for this model, or null for a valid request. */
function problemWith(body: Json, betas: string): FakeFailure | null {
  const invalid = (message: string): FakeFailure => ({
    status: 400,
    type: 'invalid_request_error',
    message,
  })

  if (!MODELS.includes(body.model)) {
    return { status: 404, type: 'not_found_error', message: `model: ${body.model}` }
  }
  if (!Number.isInteger(body.max_tokens) || body.max_tokens < 1 || body.max_tokens > 128_000) {
    return invalid('max_tokens: invalid')
  }
  if (body.thinking && body.thinking.type !== 'adaptive') {
    return invalid(`"thinking.type.${body.thinking.type}" is not supported for this model.`)
  }
  for (const name of ['temperature', 'top_p', 'top_k']) {
    if (name in body) return invalid(`${name}: not supported`)
  }
  if (['any', 'tool'].includes(body.tool_choice?.type)) {
    return invalid('tool_choice: type "tool" and "any" are not supported for this model.')
  }
  const effort = body.output_config?.effort
  if (effort !== undefined && !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) {
    return invalid('output_config.effort: invalid')
  }
  if ('fallbacks' in body && !betas.includes(FALLBACK_BETA)) {
    return invalid('fallbacks: Extra inputs are not permitted')
  }

  const messages: Json[] = body.messages
  if (!messages?.length) return invalid('messages: at least one message is required')
  if (messages[0].role !== 'user')
    return invalid('messages: first message must use the "user" role')
  if (messages.at(-1).role !== 'user') {
    return invalid('This model does not support assistant message prefill.')
  }

  let pending: string[] = []
  for (const [i, message] of messages.entries()) {
    const blocks = textOf(message.content)
    if (blocks.length === 0) return invalid(`messages.${i}: must have non-empty content`)
    const results = blocks.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id)
    if (JSON.stringify(results) !== JSON.stringify(pending)) {
      return invalid(`messages.${i}: tool_use ids were found without tool_result blocks`)
    }
    for (const [j, block] of blocks.entries()) {
      if (block.type === 'text' && !block.text.trim()) {
        return invalid(`messages.${i}: text content blocks must contain non-whitespace text`)
      }
      if (
        block.type === 'thinking' &&
        block.signature !== sign(body, messages.slice(0, i), blocks.slice(0, j))
      ) {
        return invalid(`messages.${i}.content.${j}: Invalid \`signature\` in \`thinking\` block.`)
      }
    }
    pending = blocks.filter((b) => b.type === 'tool_use').map((b) => b.id)
    // The model thinks before each tool call: a turn that comes back without
    // its thinking block was filtered
    if (pending.length > 0 && !blocks.some((b) => b.type === 'thinking')) {
      return invalid(`messages.${i}: thinking blocks cannot be modified`)
    }
  }
  return null
}

export interface FakeAnthropic {
  url: string
  /** Every request received, refused ones included. */
  requests: RecordedRequest[]
  close: () => Promise<void>
}

/**
 * @param reply decides the answer to a valid request (`turn` counts them from 0)
 */
export async function startFakeAnthropic(
  reply: (body: Json, turn: number) => FakeReply,
  port = 0,
): Promise<FakeAnthropic> {
  const requests: RecordedRequest[] = []
  let turn = 0

  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw || '{}')
    const path = (req.url ?? '').split('?')[0]
    requests.push({ path, headers: req.headers, body })

    const send = (status: number, payload: Json) => {
      res.writeHead(status, {
        'content-type': 'application/json',
        'request-id': 'req_fake',
        // The SDK retries by itself; do not make the tests wait for it
        'retry-after-ms': '1',
      })
      res.end(JSON.stringify(payload))
    }
    const fail = ({ status, type, message, errorCode }: FakeFailure) =>
      send(status, {
        type: 'error',
        error: { type, message, details: errorCode ? { error_code: errorCode } : null },
        request_id: 'req_fake',
      })

    if (req.method !== 'POST' || path !== '/v1/messages') {
      return fail({ status: 404, type: 'not_found_error', message: 'Not found' })
    }
    const key = req.headers['x-api-key'] ?? req.headers.authorization?.replace('Bearer ', '')
    if (key !== FAKE_KEY) {
      return fail({ status: 401, type: 'authentication_error', message: `invalid key ${key}` })
    }
    const problem = problemWith(body, String(req.headers['anthropic-beta'] ?? ''))
    if (problem) return fail(problem)

    const answer = reply(body, turn++)
    if (answer === 'drop') return req.socket.destroy()
    if ('status' in answer) return fail(answer)

    const thinking = { type: 'thinking', thinking: '', signature: sign(body, body.messages, []) }
    send(200, {
      id: `msg_fake_${turn}`,
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: answer.content.length > 0 ? [thinking, ...answer.content] : [],
      stop_reason: answer.stop_reason,
      stop_sequence: null,
      stop_details: answer.stop_details ?? null,
      usage: { input_tokens: 10, output_tokens: 10 },
    })
  })

  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}
