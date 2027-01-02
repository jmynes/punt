'use client'

import { useQueryClient } from '@tanstack/react-query'
import { BotIcon, EyeOffIcon, KeyIcon, Loader2Icon } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import {
  chatKeys,
  useChatSession,
  useDeleteChatSession,
  useRenameChatSession,
} from '@/hooks/queries/use-chat-sessions'
import { useProjectMembers } from '@/hooks/queries/use-members'
import { useCurrentUser } from '@/hooks/use-current-user'
import { apiFetch } from '@/lib/base-path'
import { getHelpText, type SlashCommand } from '@/lib/chat/commands'
import { extractMentionedUsernames, extractReferencedTicketKeys } from '@/lib/chat/references'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { transformMetadataToToolCalls, useChatStore } from '@/stores/chat-store'
import { useProjectsStore } from '@/stores/projects-store'
import { useSettingsStore } from '@/stores/settings-store'
import { useUIStore } from '@/stores/ui-store'
import { ChatInput } from './chat-input'
import { type ChatMessage, ChatMessageComponent } from './chat-message'
import { SessionSelector } from './session-selector'

interface StreamEvent {
  type: 'text' | 'tool_start' | 'tool_end' | 'done' | 'error'
  content?: string
  name?: string
  input?: Record<string, unknown>
  result?: string
  success?: boolean
  error?: string
}

export function ChatPanel() {
  const { chatPanelOpen, setChatPanelOpen, chatContext, activeProjectId } = useUIStore()
  const showChatPanel = useSettingsStore((s) => s.showChatPanel)
  const setShowChatPanel = useSettingsStore((s) => s.setShowChatPanel)
  const {
    currentSessionId,
    setCurrentSessionId,
    messages,
    setMessages,
    addMessage,
    updateMessage,
    clearMessages,
    _hasHydrated,
  } = useChatStore()
  const [isLoading, setIsLoading] = useState(false)
  const [isConfigured, setIsConfigured] = useState<boolean | null>(null)
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const abortControllerRef = useRef<AbortController | null>(null)
  // The session whose messages are on screen
  const shownSessionIdRef = useRef<string | null>(null)
  const currentUser = useCurrentUser()
  const queryClient = useQueryClient()

  // Get active project info for @mention and #ticket autocomplete
  const projects = useProjectsStore((s) => s.projects)
  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId),
    [projects, activeProjectId],
  )
  const projectKey = activeProject?.key

  // Fetch project members for @mention autocomplete
  const { data: members } = useProjectMembers(activeProjectId ?? '')

  // Get tickets from board store (already loaded for the active project)
  const columns = useBoardStore((s) => (activeProjectId ? s.projects[activeProjectId] : undefined))
  const allTickets = useMemo(
    () => (columns ? columns.flatMap((col) => col.tickets) : []),
    [columns],
  )

  // React Query hooks for session operations
  const {
    data: sessionData,
    isFetching: isFetchingSession,
    isPending: isSessionPending,
  } = useChatSession(currentSessionId)
  const isLoadingHistory =
    currentSessionId !== null && messages.length === 0 && isFetchingSession && isSessionPending
  const renameSession = useRenameChatSession()
  const deleteSession = useDeleteChatSession()

  // Check if user has configured their chat provider
  useEffect(() => {
    if (chatPanelOpen && isConfigured === null) {
      // First check provider and session status
      apiFetch('/api/me/claude-session')
        .then((res) => res.json())
        .then((data) => {
          const userProvider = data.provider || 'anthropic'

          if (userProvider === 'claude-cli') {
            // Claude CLI just needs session
            setIsConfigured(data.hasSession)
          } else {
            // Anthropic needs API key - check that endpoint
            return apiFetch('/api/me/anthropic-key')
              .then((res) => res.json())
              .then((keyData) => setIsConfigured(keyData.hasKey))
          }
        })
        .catch(() => setIsConfigured(false))
    }
  }, [chatPanelOpen, isConfigured])

  // Load messages when switching to a different session
  useEffect(() => {
    // Once per session: a later refetch must not replace what is on screen,
    // such as an answer that is still coming in
    if (currentSessionId === shownSessionIdRef.current) return

    if (!currentSessionId) {
      // New conversation
      shownSessionIdRef.current = null
      clearMessages()
      return
    }

    // Until the stored messages have arrived (cached ones can be behind), show
    // none: those of the previous session would be sent as part of this one
    if (isFetchingSession || sessionData?.id !== currentSessionId) {
      clearMessages()
      return
    }

    shownSessionIdRef.current = currentSessionId
    setMessages(
      sessionData.messages.map((m) => ({
        id: m.id,
        role: m.role as 'user' | 'assistant',
        content: m.content,
        toolCalls: transformMetadataToToolCalls(m.metadata),
        error: m.metadata?.error,
        sentAt: new Date(m.createdAt),
        // Messages loaded from DB are already completed
        completedAt: m.role === 'assistant' ? new Date(m.createdAt) : undefined,
      })),
    )
  }, [currentSessionId, sessionData, isFetchingSession, setMessages, clearMessages])

  // Scroll to bottom on new messages
  // biome-ignore lint/correctness/useExhaustiveDependencies: we need to scroll when messages change
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  const handleStreamEvent = useCallback(
    (messageId: string, event: StreamEvent) => {
      switch (event.type) {
        case 'text':
          // Use appendContent to avoid stale closure issues
          updateMessage(messageId, { appendContent: event.content || '' } as Partial<ChatMessage>)
          break

        case 'tool_start': {
          // For tool calls, we need to read current state - use the store directly
          const currentMessages = useChatStore.getState().messages
          const message = currentMessages.find((m) => m.id === messageId)
          if (message) {
            updateMessage(messageId, {
              toolCalls: [
                ...(message.toolCalls || []),
                {
                  name: event.name || 'unknown',
                  input: event.input || {},
                  status: 'running' as const,
                },
              ],
            })
          }
          break
        }

        case 'tool_end': {
          const msgs = useChatStore.getState().messages
          const msg = msgs.find((m) => m.id === messageId)
          if (msg) {
            updateMessage(messageId, {
              toolCalls: msg.toolCalls?.map((t) =>
                t.name === event.name && t.status === 'running'
                  ? {
                      ...t,
                      status: 'completed' as const,
                      result: event.result,
                      success: event.success,
                    }
                  : t,
              ),
            })
          }
          break
        }

        case 'error':
          // Kept apart from the content, which is sent back to the model as its own words
          updateMessage(messageId, { error: event.error ?? 'An error occurred' })
          break
      }
    },
    [updateMessage],
  )

  const sendMessage = useCallback(
    async (content: string) => {
      if (!content.trim() || isLoading) return

      // Add user message with timestamp
      const userMessage: ChatMessage = {
        id: crypto.randomUUID(),
        role: 'user',
        content,
        sentAt: new Date(),
      }
      addMessage(userMessage)
      setIsLoading(true)
      // From here on the screen is ahead of what is stored
      shownSessionIdRef.current = currentSessionId

      // Create assistant message placeholder with start timestamp
      const assistantId = crypto.randomUUID()
      const assistantMessage: ChatMessage = {
        id: assistantId,
        role: 'assistant',
        content: '',
        toolCalls: [],
        sentAt: new Date(),
      }
      addMessage(assistantMessage)

      try {
        // Create abort controller for this request
        abortControllerRef.current = new AbortController()

        // Build message history for API (include user message we just added)
        const apiMessages = [...messages, userMessage].map((m) => ({
          role: m.role,
          content: m.content,
        }))

        // Extract @mentions and #ticket references from the user message
        const mentionedUsers = extractMentionedUsernames(content)
        const referencedTickets = extractReferencedTicketKeys(content)

        const enrichedContext = {
          ...chatContext,
          ...(mentionedUsers.length > 0 ? { mentionedUsers } : {}),
          ...(referencedTickets.length > 0 ? { referencedTickets } : {}),
        }

        const response = await apiFetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: apiMessages,
            context: enrichedContext,
            sessionId: currentSessionId,
          }),
          signal: abortControllerRef.current.signal,
        })

        if (!response.ok) {
          const data = await response.json()
          throw new Error(data.error || 'Failed to send message')
        }

        if (!response.body) {
          throw new Error('No response body')
        }

        // Process SSE stream
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let newSessionId: string | null = null

        while (true) {
          const { done, value } = await reader.read()
          if (done) break

          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() || ''

          for (const line of lines) {
            if (line.startsWith('data: ')) {
              const data = line.slice(6)
              try {
                const event: StreamEvent & { sessionId?: string } = JSON.parse(data)
                // Also when the stored session was deleted: the server starts a new one
                if (event.sessionId && event.sessionId !== currentSessionId) {
                  newSessionId = event.sessionId
                }
                handleStreamEvent(assistantId, event)
              } catch {
                // Ignore parse errors
              }
            }
          }
        }

        // Mark assistant message as completed
        updateMessage(assistantId, { completedAt: new Date() })

        // If a new session was created, update the store
        if (newSessionId) {
          shownSessionIdRef.current = newSessionId
          setCurrentSessionId(newSessionId)
        }
        // What is cached of the conversation is now one turn behind
        queryClient.invalidateQueries({ queryKey: chatKeys.all })
      } catch (error) {
        // Ignore abort errors (user cancelled)
        if (error instanceof Error && error.name === 'AbortError') {
          return
        }

        // Detect timeout and network errors for user-friendly messaging (PUNT-331)
        const isTimeoutOrNetwork =
          error instanceof Error &&
          (error.name === 'TimeoutError' ||
            error.message.toLowerCase().includes('timeout') ||
            error.message.toLowerCase().includes('network') ||
            error.message.includes('Failed to fetch'))

        const errorMessage = isTimeoutOrNetwork
          ? 'The request timed out or a network error occurred. You can try again by resending your message, or check your connection and provider settings in Profile > Claude Chat.'
          : error instanceof Error
            ? error.message
            : 'An error occurred'

        // Mark any stuck "running" tool calls as failed (PUNT-330)
        const currentMsgs = useChatStore.getState().messages
        const assistantMsg = currentMsgs.find((m) => m.id === assistantId)
        const hasRunningTools = assistantMsg?.toolCalls?.some((t) => t.status === 'running')

        if (hasRunningTools && assistantMsg) {
          updateMessage(assistantId, {
            error: errorMessage,
            completedAt: new Date(),
            toolCalls: assistantMsg.toolCalls?.map((t) =>
              t.status === 'running'
                ? { ...t, status: 'completed' as const, success: false, result: 'Interrupted' }
                : t,
            ),
          })
        } else {
          updateMessage(assistantId, {
            error: errorMessage,
            completedAt: new Date(),
          })
        }
      } finally {
        setIsLoading(false)
        abortControllerRef.current = null
      }
    },
    [
      messages,
      chatContext,
      isLoading,
      handleStreamEvent,
      addMessage,
      updateMessage,
      currentSessionId,
      setCurrentSessionId,
      queryClient,
    ],
  )

  const stopStreaming = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
    }
    // Mark the last assistant message as completed with whatever content it has so far
    const currentMsgs = useChatStore.getState().messages
    const lastMsg = currentMsgs[currentMsgs.length - 1]
    if (lastMsg?.role === 'assistant' && !lastMsg.completedAt) {
      updateMessage(lastMsg.id, {
        completedAt: new Date(),
        toolCalls: lastMsg.toolCalls?.map((t) =>
          t.status === 'running'
            ? { ...t, status: 'completed' as const, success: false, result: 'Stopped' }
            : t,
        ),
      })
    }
    setIsLoading(false)
  }, [updateMessage])

  const clearChat = useCallback(() => {
    // Abort any in-progress request
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
    }
    clearMessages()
    setIsLoading(false)
  }, [clearMessages])

  const handleDismiss = useCallback(() => {
    setChatPanelOpen(false)
    setShowChatPanel(false)
    showToast.info('Chat panel hidden. Re-enable in Preferences > Appearance.')
  }, [setChatPanelOpen, setShowChatPanel])

  // Handle slash commands
  const handleCommand = useCallback(
    (command: SlashCommand, args?: string) => {
      switch (command.name) {
        case 'new':
          clearChat()
          setCurrentSessionId(null)
          showToast.success('Started new conversation')
          break

        case 'clear':
          clearChat()
          showToast.success('Conversation cleared')
          break

        case 'rename':
          if (!currentSessionId) {
            showToast.error('No conversation to rename')
            return
          }
          if (!args?.trim()) {
            showToast.error('Please provide a name: /rename <name>')
            return
          }
          renameSession.mutate({ sessionId: currentSessionId, name: args.trim() })
          break

        case 'delete':
          if (!currentSessionId) {
            showToast.error('No conversation to delete')
            return
          }
          if (confirm('Delete this conversation?')) {
            deleteSession.mutate(currentSessionId)
            setCurrentSessionId(null)
            clearMessages()
          }
          break

        case 'help':
          // Add a local help message
          addMessage({
            id: crypto.randomUUID(),
            role: 'assistant',
            content: getHelpText(),
          })
          break
      }
    },
    [
      currentSessionId,
      setCurrentSessionId,
      clearChat,
      clearMessages,
      renameSession,
      deleteSession,
      addMessage,
    ],
  )

  if (!showChatPanel) {
    return null
  }

  return (
    <Sheet open={chatPanelOpen} onOpenChange={setChatPanelOpen}>
      <SheetContent side="right" className="flex w-full flex-col p-0 sm:max-w-md">
        <SheetHeader className="border-b border-zinc-800 px-4 py-3 pr-14">
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-purple-600">
              <BotIcon className="h-4 w-4 text-white" />
            </div>
            <div className="flex-1 min-w-0">
              <SheetTitle className="text-base sr-only">Claude Chat</SheetTitle>
              <SessionSelector currentSessionId={currentSessionId} onSelect={setCurrentSessionId} />
              <SheetDescription className="text-xs">
                Manage tickets with natural language
              </SheetDescription>
            </div>
            {messages.length > 0 && (
              <Button
                variant="ghost"
                size="sm"
                onClick={clearChat}
                className="text-xs text-zinc-400 hover:text-zinc-100 shrink-0"
              >
                Clear
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon"
              onClick={handleDismiss}
              className="h-8 w-8 text-zinc-400 hover:text-zinc-100 shrink-0"
              title="Hide chat panel"
            >
              <EyeOffIcon className="h-4 w-4" />
            </Button>
          </div>
        </SheetHeader>

        {/* Messages area */}
        <div className="flex-1 overflow-y-auto p-4">
          {isConfigured === false ? (
            <NotConfiguredMessage onNavigate={() => setChatPanelOpen(false)} />
          ) : messages.length === 0 ? (
            <EmptyState onSuggestionClick={sendMessage} />
          ) : (
            <div className="flex flex-col gap-4">
              {messages.map((message) => (
                <ChatMessageComponent key={message.id} message={message} user={currentUser} />
              ))}
              {isLoading && messages[messages.length - 1]?.content === '' && (
                <div className="flex items-center gap-2 text-sm text-zinc-400">
                  <Loader2Icon className="h-4 w-4 animate-spin" />
                  Thinking...
                </div>
              )}
              <div ref={messagesEndRef} />
            </div>
          )}
        </div>

        {/* Input area */}
        {isConfigured !== false && (
          <ChatInput
            onSend={sendMessage}
            onCommand={handleCommand}
            onStop={stopStreaming}
            isLoading={isLoading}
            disabled={isConfigured === null || isLoadingHistory}
            members={members}
            tickets={allTickets}
            projectKey={projectKey}
          />
        )}
      </SheetContent>
    </Sheet>
  )
}

function NotConfiguredMessage({ onNavigate }: { onNavigate: () => void }) {
  const router = useRouter()
  const buttonRef = useRef<HTMLButtonElement>(null)

  // Autofocus the button when shown
  useEffect(() => {
    // Small delay to ensure the sheet animation has completed
    const timer = setTimeout(() => {
      buttonRef.current?.focus()
    }, 100)
    return () => clearTimeout(timer)
  }, [])

  const handleClick = () => {
    onNavigate()
    router.push('/account/chat')
  }

  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-yellow-500/20">
        <KeyIcon className="h-6 w-6 text-yellow-400" />
      </div>
      <div>
        <p className="font-medium text-zinc-100">Configuration Required</p>
        <p className="mt-1 text-sm text-zinc-400">
          Configure your chat provider in settings to use Claude Chat
        </p>
      </div>
      <Button ref={buttonRef} onClick={handleClick} className="bg-purple-600 hover:bg-purple-700">
        Go to Settings
      </Button>
    </div>
  )
}

function EmptyState({ onSuggestionClick }: { onSuggestionClick: (message: string) => void }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-purple-600/20">
        <BotIcon className="h-6 w-6 text-purple-400" />
      </div>
      <div>
        <p className="font-medium text-zinc-100">How can I help?</p>
        <p className="mt-1 text-sm text-zinc-400">
          Ask me to list tickets, create issues, or check on sprints
        </p>
      </div>
      <div className="flex flex-wrap justify-center gap-2 text-xs">
        {[
          'List my open tickets',
          'Create a bug for login issue',
          'Show sprint status',
          'What tickets are high priority?',
        ].map((suggestion) => (
          <button
            type="button"
            key={suggestion}
            onClick={() => onSuggestionClick(suggestion)}
            className="rounded-full bg-zinc-800 px-3 py-1.5 text-zinc-300 hover:bg-zinc-700 hover:text-zinc-100 transition-colors cursor-pointer"
          >
            {suggestion}
          </button>
        ))}
      </div>
    </div>
  )
}
