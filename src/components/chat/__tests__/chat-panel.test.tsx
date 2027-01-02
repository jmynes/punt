/** An error is shown with the answer, and is not sent back to the model as part of it. */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/base-path', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/base-path')>()),
  apiFetch,
}))
vi.mock('@/hooks/use-current-user', () => ({ useCurrentUser: () => null }))

import { useChatStore } from '@/stores/chat-store'
import { useSettingsStore } from '@/stores/settings-store'
import { useUIStore } from '@/stores/ui-store'
import { ChatPanel } from '../chat-panel'

const json = (body: unknown) => new Response(JSON.stringify(body))
const stream = (...events: unknown[]) =>
  new Response(`: keepalive\n\n${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}`)

const answers: Response[] = []
const sent: Array<{ role: string; content: string }[]> = []

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  sent.length = 0
  apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/chat') {
      sent.push(JSON.parse(String(init?.body)).messages)
      return answers.shift()
    }
    if (url === '/api/me/claude-session') return json({ provider: 'anthropic' })
    if (url === '/api/me/anthropic-key') return json({ hasKey: true })
    return json([])
  })
  useChatStore.setState({ messages: [], currentSessionId: null })
  useSettingsStore.setState({ showChatPanel: true })
  useUIStore.setState({ chatPanelOpen: true })
})

it('keeps the error out of the conversation', async () => {
  answers.push(
    stream({ type: 'text', content: 'Half an' }, { type: 'error', error: 'It was cut off' }),
    stream({ type: 'text', content: 'Whole' }, { type: 'done' }),
  )
  const user = userEvent.setup()
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ChatPanel />
    </QueryClientProvider>,
  )
  const input = await screen.findByRole('textbox')
  await waitFor(() => expect(input).toBeEnabled())

  await user.type(input, 'One{Enter}')
  expect((await screen.findByRole('alert')).textContent).toBe('It was cut off')
  await waitFor(() => expect(input).toBeEnabled())

  await user.type(input, 'Two{Enter}')
  await screen.findByText('Whole')
  expect(sent[1]).toEqual([
    { role: 'user', content: 'One' },
    { role: 'assistant', content: 'Half an' },
    { role: 'user', content: 'Two' },
  ])
})

it('shows a stored conversation once it has loaded, and sends it along', async () => {
  const at = '2027-01-01T00:00:00.000Z'
  const stored = [
    { id: 'm1', role: 'user', content: 'Earlier', metadata: null, createdAt: at },
    { id: 'm2', role: 'assistant', content: '', metadata: { error: 'Declined' }, createdAt: at },
  ]
  const base = apiFetch.getMockImplementation()
  apiFetch.mockImplementation(async (url: string, init?: RequestInit) =>
    url === '/api/chat/sessions/s1' ? json({ id: 's1', messages: stored }) : base?.(url, init),
  )
  answers.push(stream({ type: 'text', content: 'Whole', sessionId: 's1' }, { type: 'done' }))
  useChatStore.setState({ currentSessionId: 's1' })
  const user = userEvent.setup()
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ChatPanel />
    </QueryClientProvider>,
  )

  expect(await screen.findByText('Earlier')).toBeInTheDocument()
  expect(screen.getByRole('alert')).toHaveTextContent('Declined')
  const input = screen.getByRole('textbox')
  await waitFor(() => expect(input).toBeEnabled())
  await user.type(input, 'Now{Enter}')
  // The refetch after the answer does not replace what is on screen
  expect(await screen.findByText('Whole')).toBeInTheDocument()
  await waitFor(() => expect(input).toBeEnabled())
  expect(screen.getByText('Whole')).toBeInTheDocument()
  expect(sent[0].map((m) => m.content)).toEqual(['Earlier', '', 'Now'])
})
