/**
 * The Claude CLI provider is offered only where a system admin has switched it
 * on; a user who had chosen it before is told what to do.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@/__tests__/utils/test-utils'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('@/lib/base-path', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/base-path')>()),
  apiFetch,
}))

import { ClaudeChatTab } from '../claude-chat-tab'

function serverAnswers(session: { cliEnabled?: boolean; provider?: string; hasSession?: boolean }) {
  apiFetch.mockImplementation(async (url: string) =>
    Response.json(
      url.includes('anthropic-key')
        ? { hasKey: false, keyHint: null }
        : { provider: 'anthropic', hasSession: false, ...session },
    ),
  )
}

const cliOption = () => screen.queryByRole('radio', { name: /Claude CLI/ })

beforeEach(() => {
  apiFetch.mockReset()
})

describe('ClaudeChatTab', () => {
  it('does not offer the Claude CLI while it is switched off', async () => {
    serverAnswers({ cliEnabled: false })
    render(<ClaudeChatTab isDemo={false} />)
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/me/claude-session'))
    expect(screen.getByRole('radio', { name: /Anthropic API/ })).toBeInTheDocument()
    expect(cliOption()).toBeNull()
    expect(screen.queryByText(/switched off on this server/)).toBeNull()
  })

  it('offers it once it is switched on', async () => {
    serverAnswers({ cliEnabled: true })
    render(<ClaudeChatTab isDemo={false} />)
    await waitFor(() => expect(cliOption()).toBeInTheDocument())
  })

  it('tells a user who had chosen it, who can remove the stored session', async () => {
    serverAnswers({ cliEnabled: false, provider: 'claude-cli', hasSession: true })
    render(<ClaudeChatTab isDemo={false} />)
    expect(await screen.findByText(/switched off on this server/)).toHaveTextContent(
      'Choose the Anthropic API',
    )
    expect(screen.getByRole('button', { name: /Remove stored session/ })).toBeInTheDocument()
    expect(cliOption()).toBeNull()
    expect(screen.queryByPlaceholderText(/credentials\.json/)).toBeNull()
  })
})
