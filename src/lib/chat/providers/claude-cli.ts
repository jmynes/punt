/**
 * Claude Code CLI chat provider (Experimental)
 * Runs the Claude CLI on the server with the user's own Claude subscription.
 * Off until a system admin switches it on; how the program is confined is in
 * `claude-cli-process.ts`.
 */

import { decryptSession, validateSessionCredentials } from '@/lib/chat/encryption'
import { db } from '@/lib/db'
import { isClaudeCliChatEnabled } from '@/lib/system-settings'
import { runClaudeCli } from './claude-cli-process'
import type { ChatProvider, ChatProviderParams, StreamEvent } from './types'

/** What a user is told who has this provider selected, or tries to, while it is off. */
export const CLAUDE_CLI_DISABLED =
  'The Claude CLI chat provider is switched off on this server. Choose the Anthropic API in Profile > Claude Chat, or ask an administrator to switch it on.'

/** The tools at work: id of the call -> name of the tool */
type RunningTools = Map<string, string>

interface StreamJsonEvent {
  type:
    | 'text'
    | 'tool_use'
    | 'tool_result'
    | 'done'
    | 'error'
    | 'system'
    | 'assistant'
    | 'result'
    | 'user'
  subtype?: string
  text?: string
  // For assistant messages
  message?: {
    content?: Array<{
      type: string
      text?: string
      id?: string
      name?: string
      tool_use_id?: string
      is_error?: boolean
      input?: unknown
    }>
  }
  // For result events
  num_turns?: number
  tool?: {
    name: string
    input?: Record<string, unknown>
  }
  result?: string
  success?: boolean
  error?: string
}

export class ClaudeCliProvider implements ChatProvider {
  readonly id = 'claude-cli' as const
  readonly name = 'Claude CLI (Experimental)'
  readonly experimental = true

  async unavailableReason(): Promise<string | null> {
    return (await isClaudeCliChatEnabled()) ? null : CLAUDE_CLI_DISABLED
  }

  async isConfigured(userId: string): Promise<boolean> {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { claudeSessionEncrypted: true },
    })
    return !!user?.claudeSessionEncrypted
  }

  async sendMessage(params: ChatProviderParams): Promise<void> {
    const { messages, userId, systemPrompt, onEvent } = params

    const unavailable = await this.unavailableReason()
    if (unavailable) {
      onEvent({ type: 'error', error: unavailable })
      return
    }

    // Get user's encrypted session and MCP key
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { claudeSessionEncrypted: true, mcpApiKeyEncrypted: true },
    })

    if (!user?.claudeSessionEncrypted) {
      onEvent({
        type: 'error',
        error: 'No Claude session configured. Upload your credentials in Profile > Claude Chat.',
      })
      return
    }

    // Decrypt session credentials
    let credentials: unknown
    try {
      const decrypted = decryptSession(user.claudeSessionEncrypted)
      credentials = JSON.parse(decrypted)
    } catch {
      onEvent({
        type: 'error',
        error: 'Failed to decrypt session credentials. Please re-upload your credentials.',
      })
      return
    }

    if (!validateSessionCredentials(credentials)) {
      onEvent({
        type: 'error',
        error: 'Invalid session credentials format. Please re-upload your credentials.',
      })
      return
    }

    // Decrypt MCP API key if available (for PUNT MCP server access)
    let mcpApiKey: string | null = null
    if (user.mcpApiKeyEncrypted) {
      try {
        mcpApiKey = decryptSession(user.mcpApiKeyEncrypted)
      } catch {
        // MCP key decryption failed - chat will work but without PUNT tools
        console.warn('[Claude CLI] Failed to decrypt MCP API key')
      }
    }

    // Track running tools per invocation (not on the singleton instance)
    // to prevent cross-user state corruption under concurrency.
    const runningTools: RunningTools = new Map()
    const textState = { hasEmittedText: false }

    const failure = await runClaudeCli({
      prompt: this.buildPrompt(messages, systemPrompt),
      credentials,
      mcpApiKey,
      onOutput: (event) =>
        this.handleStreamEvent(
          event as unknown as StreamJsonEvent,
          onEvent,
          runningTools,
          textState,
        ),
    })
    if (failure) onEvent({ type: 'error', error: failure })
    onEvent({ type: 'done' })
  }

  private buildPrompt(
    messages: Array<{ role: string; content: string }>,
    systemPrompt: string,
  ): string {
    // Build a combined prompt from conversation history
    let prompt = `System context:\n${systemPrompt}\n\n`

    // Add conversation history
    if (messages.length > 1) {
      prompt += 'Previous conversation:\n'
      for (const msg of messages.slice(0, -1)) {
        const role = msg.role === 'user' ? 'User' : 'Assistant'
        prompt += `${role}: ${msg.content}\n`
      }
      prompt += '\n'
    }

    // Add the current user message
    const lastMessage = messages[messages.length - 1]
    if (lastMessage) {
      prompt += `Current request: ${lastMessage.content}`
    }

    return prompt
  }

  private handleStreamEvent(
    event: StreamJsonEvent,
    onEvent: (event: StreamEvent) => void,
    runningTools: RunningTools,
    textState: { hasEmittedText: boolean },
  ): void {
    switch (event.type) {
      case 'system':
        // Initialization event - clear tool tracking
        runningTools.clear()
        break

      case 'user':
        // User events contain the tool results, refused and failed ones too
        if (!Array.isArray(event.message?.content)) break
        for (const block of event.message.content) {
          const name = block.tool_use_id && runningTools.get(block.tool_use_id)
          if (block.type !== 'tool_result' || !name) continue
          onEvent({ type: 'tool_end', name, success: block.is_error !== true })
          runningTools.delete(block.tool_use_id as string)
        }
        break

      case 'assistant':
        // Extract text from assistant message content
        if (event.message?.content) {
          for (const block of event.message.content) {
            if (block.type === 'text' && block.text) {
              // Add separator between text from different response turns
              // to prevent sentences from running together
              if (textState.hasEmittedText) {
                onEvent({ type: 'text', content: '\n\n' })
              }
              onEvent({ type: 'text', content: block.text })
              textState.hasEmittedText = true
            } else if (block.type === 'tool_use' && block.name) {
              runningTools.set(block.id ?? block.name, block.name)
              onEvent({
                type: 'tool_start',
                name: block.name,
                input: block.input as Record<string, unknown> | undefined,
              })
            }
          }
        }
        break

      case 'result':
        // Final result - mark any remaining tools as complete
        for (const toolName of runningTools.values()) {
          onEvent({
            type: 'tool_end',
            name: toolName,
            success: event.subtype === 'success',
          })
        }
        runningTools.clear()
        break

      case 'text':
        if (event.text) {
          onEvent({ type: 'text', content: event.text })
        }
        break

      case 'tool_use':
        if (event.tool) {
          onEvent({
            type: 'tool_start',
            name: event.tool.name,
            input: event.tool.input,
          })
        }
        break

      case 'tool_result':
        if (event.tool) {
          onEvent({
            type: 'tool_end',
            name: event.tool.name,
            result: event.result,
            success: event.success ?? true,
          })
        }
        break

      case 'error':
        onEvent({ type: 'error', error: event.error || 'Unknown error' })
        break

      case 'done':
        // Sent by sendMessage when the program has ended
        break
    }
  }
}
