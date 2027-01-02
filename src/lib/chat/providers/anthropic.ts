/**
 * Anthropic API chat provider
 * Uses user's Anthropic API key to call Claude directly
 */

import Anthropic from '@anthropic-ai/sdk'
import { readAnthropicKey } from '@/lib/chat/anthropic-key'
import { executeTool } from '@/lib/chat/executor'
import { type ChatToolName, chatTools } from '@/lib/chat/tools'
import { db } from '@/lib/db'
import { loggableError } from '@/lib/loggable-error'
import type { ChatMessage, ChatProvider, ChatProviderParams } from './types'

type Message = Anthropic.Beta.BetaMessage
type MessageParam = Anthropic.Beta.BetaMessageParam
type ToolUse = Anthropic.Beta.BetaToolUseBlock
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam

/** The model every chat request goes to. The user pays for it with their own key. */
export const CHAT_MODEL = 'claude-sonnet-5-6'

/**
 * Upper limit of one response. Thinking counts towards it, also when it is not
 * returned. Requests are not streamed, and the SDK's timeout allows for this size.
 */
const MAX_TOKENS = 16_000

/** Requests to the model for one user message: what bounds the tool loop. */
export const MAX_MODEL_REQUESTS = 20

/**
 * What the next request starts from: the text of the conversation.
 *
 * Thinking blocks and tool calls live only inside the loop of one user message
 * (`sendMessage`); they are not stored. That is valid, because a thinking block
 * is needed only while its tool calls are being answered.
 *
 * The API refuses empty text and a conversation that starts with the
 * assistant. Both occur here: an answer that was stopped or consisted of tool
 * calls only has no text, and the client's /help text can come first.
 */
function toModelMessages(messages: ChatMessage[]): MessageParam[] {
  const withText = messages.filter((m) => m.content.trim() !== '')
  const firstQuestion = withText.findIndex((m) => m.role === 'user')
  if (firstQuestion === -1) return []
  return withText.slice(firstQuestion).map((m) => ({ role: m.role, content: m.content }))
}

/** What the user is told when the model stopped for any reason but a finished answer. */
function stopMessage(reason: Message['stop_reason']): string {
  switch (reason) {
    case 'refusal':
      return 'Claude declined this request for safety reasons. Try wording it differently, or start a new conversation.'
    case 'max_tokens':
      return 'The answer was cut off because it became too long. Ask for a shorter answer, or for one part at a time.'
    case 'model_context_window_exceeded':
      return 'The conversation has become too long for Claude. Start a new conversation.'
    case 'schema_enforcement_failed':
      return 'Claude gave an unusable answer. Please try again.'
    default:
      // pause_turn, compaction and server_timeout belong to features the chat
      // does not use; a reason added later also ends here
      return 'Claude stopped unexpectedly. Please try again.'
  }
}

/** What the user is told about a failed request. Never the server's own text. */
function errorMessage(error: unknown): string {
  // Subclasses first. A spend cap is a 429 that waiting a moment does not fix.
  if (
    error instanceof Anthropic.EnforcedSpendLimitReachedError ||
    error instanceof Anthropic.ContractSpendLimitReachedError
  ) {
    return 'Your Anthropic account has reached its monthly spend limit. Raise the limit in the Claude Console, or wait until it resets.'
  }
  if (error instanceof Anthropic.AuthenticationError) {
    return 'Anthropic did not accept your API key. Please check your key in Profile > Claude Chat.'
  }
  if (error instanceof Anthropic.PaymentRequiredError) {
    return 'Your Anthropic account has a billing problem or no credit left. Check Billing in the Claude Console.'
  }
  if (error instanceof Anthropic.PermissionDeniedError) {
    return 'Your Anthropic API key is not allowed to make this request. Check its workspace and permissions in the Claude Console.'
  }
  if (error instanceof Anthropic.NotFoundError) {
    return `The model ${CHAT_MODEL} is not available to your Anthropic account, or has been retired. Please tell your administrator.`
  }
  if (error instanceof Anthropic.ContentTooLargeError) {
    return 'The conversation has become too long for Claude. Start a new conversation.'
  }
  if (error instanceof Anthropic.RateLimitError) {
    return 'Anthropic rate limit exceeded. Please wait a moment and try again.'
  }
  if (error instanceof Anthropic.OverloadedError) {
    return 'Claude is overloaded at the moment. Please try again in a few minutes.'
  }
  if (error instanceof Anthropic.InternalServerError) {
    return 'There is a problem at Anthropic at the moment. Please try again in a few minutes.'
  }
  if (error instanceof Anthropic.BadRequestError) {
    // Also how the API reports a used-up credit balance, a spend limit the
    // account set itself and a conversation that no longer fits. Only the
    // text tells them apart, and the text is not something to rely on.
    return 'Anthropic did not accept the request. Your account may be out of credit or at its spend limit (see Billing in the Claude Console), or the conversation may be too long: then start a new one.'
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return 'The server could not reach Anthropic. Please try again in a moment.'
  }
  return 'Something went wrong while talking to Claude. Please try again.'
}

/** For the server log: enough to find the request in the Claude Console, no message text. */
function logFailure(error: unknown) {
  if (error instanceof Anthropic.APIError) {
    const { name, status, type, errorCode, requestID } = error
    console.error('[Claude Chat] Anthropic request failed:', {
      name,
      status,
      type,
      errorCode,
      requestID,
    })
  } else {
    console.error('[Claude Chat] Chat failed:', loggableError(error))
  }
}

export class AnthropicProvider implements ChatProvider {
  readonly id = 'anthropic' as const
  readonly name = 'Anthropic API'
  readonly experimental = false

  async isConfigured(userId: string): Promise<boolean> {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { anthropicApiKey: true },
    })
    return !!user?.anthropicApiKey
  }

  async sendMessage(params: ChatProviderParams): Promise<void> {
    const { messages, userId, agent, systemPrompt, onEvent } = params

    // Get user's API key
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { anthropicApiKey: true },
    })

    const apiKey = readAnthropicKey(user?.anthropicApiKey)
    if (!apiKey) {
      onEvent({
        type: 'error',
        error: user?.anthropicApiKey
          ? 'Your saved Anthropic API key cannot be read on this server. Enter it again in Profile > Claude Chat.'
          : 'No Anthropic API key configured. Add your key in Profile > Claude Chat.',
      })
      return
    }

    const conversation = toModelMessages(messages)
    if (conversation.at(-1)?.role !== 'user') {
      onEvent({ type: 'error', error: 'There is no message to answer.' })
      return
    }

    let hasEmittedText = false
    let hasRunTools = false

    const showText = (response: Message) => {
      for (const block of response.content) {
        if (block.type !== 'text' || !block.text) continue
        // Add separator between text from different response turns
        // to prevent sentences from running together
        if (hasEmittedText) {
          onEvent({ type: 'text', content: '\n\n' })
        }
        onEvent({ type: 'text', content: block.text })
        hasEmittedText = true
      }
    }

    const fail = (error: string) => {
      onEvent({
        type: 'error',
        error: hasRunTools ? `${error} The steps shown above were already carried out.` : error,
      })
    }

    const runTool = async (call: ToolUse): Promise<ToolResult> => {
      const input = call.input as Record<string, unknown>
      onEvent({ type: 'tool_start', name: call.name, input })
      hasRunTools = true
      // Checks the input against the tool's schema before it does anything
      const { result, success } = await executeTool(call.name as ChatToolName, input, userId, agent)
      onEvent({ type: 'tool_end', name: call.name, result, success })
      return { type: 'tool_result', tool_use_id: call.id, content: result, is_error: !success }
    }

    try {
      const anthropic = new Anthropic({ apiKey })

      for (let request = 0; request < MAX_MODEL_REQUESTS; request++) {
        const response = await anthropic.beta.messages.create({
          model: CHAT_MODEL,
          max_tokens: MAX_TOKENS,
          thinking: { type: 'adaptive' },
          output_config: { effort: 'medium' },
          // When a safety check declines a request, the API asks the model
          // Anthropic recommends for that case instead, within this request
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          // The same in every round, and `conversation` only grows: the API
          // refuses a thinking block when anything before it has changed
          system: systemPrompt,
          tools: chatTools,
          messages: conversation,
        })

        // Before anything in the answer is used: only a finished answer is
        // shown as one, and only `tool_use` means the tool calls are complete
        switch (response.stop_reason) {
          case 'end_turn':
          case 'stop_sequence':
            showText(response)
            if (!hasEmittedText) {
              fail('Claude gave no answer. Please try again.')
              return
            }
            onEvent({ type: 'done' })
            return

          case 'tool_use': {
            showText(response)
            const results: ToolResult[] = []
            for (const block of response.content) {
              if (block.type === 'tool_use') results.push(await runTool(block))
            }
            // The whole answer goes back unchanged, empty thinking blocks included
            conversation.push(
              { role: 'assistant', content: response.content },
              { role: 'user', content: results },
            )
            break
          }

          case 'max_tokens':
          case 'model_context_window_exceeded':
            // Incomplete, but what there is of the text is worth reading
            showText(response)
            fail(stopMessage(response.stop_reason))
            return

          default:
            fail(stopMessage(response.stop_reason))
            return
        }
      }

      fail('Claude needed too many steps for this request and was stopped. Try a smaller request.')
    } catch (error) {
      logFailure(error)
      fail(errorMessage(error))
    }
  }
}
