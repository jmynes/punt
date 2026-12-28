/**
 * The webhook part of the project Hooks settings tab: the notice that
 * webhooks are being rejected, and the "Accept unsigned webhooks" switch.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/base-path'
import { HooksTab } from '../hooks-tab'

vi.mock('@/lib/base-path', () => ({
  apiFetch: vi.fn(),
  withBasePath: (path: string) => path,
  basePath: '',
}))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: vi.fn(() => 'tab-1') }))
vi.mock('@/lib/toast', () => ({
  showToast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))

const permission = vi.hoisted(() => ({ canEditSettings: true }))
vi.mock('@/hooks/use-permissions', () => ({
  useHasPermission: () => permission.canEditSettings,
}))

const mockApiFetch = vi.mocked(apiFetch)

/** What the server has stored for the project. */
let server: {
  repositoryUrl: string | null
  hasWebhookSecret: boolean
  acceptUnsignedWebhooks: boolean
}

function config() {
  return {
    projectId: 'p1',
    projectKey: 'PUNT',
    projectName: 'Punt',
    repositoryProvider: null,
    localPath: null,
    defaultBranch: null,
    branchTemplate: null,
    agentGuidance: null,
    monorepoPath: null,
    environmentBranches: null,
    commitPatterns: null,
    effectiveBranchTemplate: '{type}/{key}-{slug}',
    effectiveAgentGuidance: null,
    systemDefaults: {
      branchTemplate: '{type}/{key}-{slug}',
      agentGuidance: null,
      environmentBranches: null,
      commitPatterns: null,
    },
    ...server,
  }
}

function patches() {
  return mockApiFetch.mock.calls
    .filter(([, init]) => init?.method === 'PATCH')
    .map(([url, init]) => ({ url: String(url), body: JSON.parse(String(init?.body)) }))
}

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

const NOTICE = 'Webhooks for this project are being rejected'

async function renderTab() {
  render(<HooksTab projectId="p1" projectKey="PUNT" />, { wrapper })
  return screen.findByRole('switch', { name: 'Accept unsigned webhooks' })
}

beforeEach(() => {
  vi.clearAllMocks()
  permission.canEditSettings = true
  server = {
    repositoryUrl: 'https://github.com/owner/repo',
    hasWebhookSecret: false,
    acceptUnsignedWebhooks: false,
  }
  mockApiFetch.mockImplementation(async (_input, init) => {
    if (init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body))
      if (typeof body.acceptUnsignedWebhooks === 'boolean') {
        server.acceptUnsignedWebhooks = body.acceptUnsignedWebhooks
      }
    }
    return new Response(JSON.stringify(config()), { status: 200 })
  })
})

describe('the notice that webhooks are being rejected', () => {
  it('is shown for a project with a repository, no secret and no opt-in', async () => {
    await renderTab()

    const notice = screen.getByRole('alert')
    expect(notice).toHaveTextContent(NOTICE)
    // And says how to fix it: a secret, or the opt-in
    expect(notice).toHaveTextContent('generate a webhook secret')
    expect(notice).toHaveTextContent('Accept unsigned webhooks')
  })

  it.each([
    ['has a webhook secret', { hasWebhookSecret: true }],
    ['accepts unsigned webhooks', { acceptUnsignedWebhooks: true }],
    ['has no repository', { repositoryUrl: null }],
  ])('is not shown when the project %s', async (_name, state) => {
    Object.assign(server, state)

    await renderTab()

    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument()
  })
})

describe('the "Accept unsigned webhooks" switch', () => {
  it('is off by default and comes with a warning about what it allows', async () => {
    const toggle = await renderTab()

    expect(toggle).not.toBeChecked()
    expect(screen.getByText(/anyone who knows this project's repository URL/i)).toBeInTheDocument()
  })

  it('saves the opt-in through the repository settings, and the notice goes away', async () => {
    const toggle = await renderTab()

    await userEvent.click(toggle)

    await waitFor(() =>
      expect(patches()).toEqual([
        { url: '/api/projects/PUNT/repository', body: { acceptUnsignedWebhooks: true } },
      ]),
    )
    await waitFor(() => expect(toggle).toBeChecked())
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument()
  })

  it('can be switched off again', async () => {
    server.acceptUnsignedWebhooks = true
    const toggle = await renderTab()
    expect(toggle).toBeChecked()

    await userEvent.click(toggle)

    await waitFor(() => expect(patches()[0]?.body).toEqual({ acceptUnsignedWebhooks: false }))
    expect(await screen.findByText(NOTICE)).toBeInTheDocument()
  })

  it('cannot be changed by someone who may not change the project settings', async () => {
    permission.canEditSettings = false
    const toggle = await renderTab()

    expect(toggle).toBeDisabled()
    await userEvent.click(toggle)
    expect(patches()).toEqual([])
  })

  it('says that it has no effect while a webhook secret is set', async () => {
    server.hasWebhookSecret = true

    await renderTab()

    expect(screen.getByText(/Not used while a webhook secret is set/)).toBeInTheDocument()
  })
})
