/**
 * Chat provider types and interfaces
 */

import type { AgentContext } from '@/lib/audit'

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface ChatContext {
  projectId?: string
  ticketKey?: string
}

export interface StreamEvent {
  type: 'text' | 'tool_start' | 'tool_end' | 'done' | 'error'
  content?: string
  name?: string
  input?: Record<string, unknown>
  result?: string
  success?: boolean
  error?: string
}

export interface ChatProviderParams {
  messages: ChatMessage[]
  context?: ChatContext
  userId: string
  /**
   * The `requireAuth()` user when the chat request was made with an agent's
   * API key: what the tools write is attributed to that agent.
   */
  agent?: AgentContext | null
  systemPrompt: string
  onEvent: (event: StreamEvent) => void
}

export interface ChatProvider {
  /**
   * Provider identifier
   */
  readonly id: 'anthropic' | 'claude-cli'

  /**
   * Human-readable provider name
   */
  readonly name: string

  /**
   * Whether this provider is experimental
   */
  readonly experimental: boolean

  /**
   * Send a message and stream the response
   */
  sendMessage(params: ChatProviderParams): Promise<void>

  /**
   * Why nobody can use this provider at the moment (null: it can be used).
   * Absent for a provider that is always there.
   */
  unavailableReason?(): Promise<string | null>

  /**
   * Check if this provider is configured for a user
   */
  isConfigured(userId: string): Promise<boolean>
}

export type ChatProviderId = ChatProvider['id']
