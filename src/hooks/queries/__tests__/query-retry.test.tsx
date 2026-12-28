/**
 * A query that is answered with a 4xx must not be retried: after a project is
 * deleted, its members and roles queries answer 404 on every attempt. Uses the
 * app's own query client, so the default `retry` rule is the one under test.
 */

import { QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/base-path'
import { APIDataProvider } from '@/lib/data-provider/api-provider'
import { HttpError } from '@/lib/http-error'
import { createAppQueryClient } from '@/lib/query-client'
import { useMyPermissions } from '../../use-permissions'
import { useProjectMembers } from '../use-members'
import { useProjectDetail } from '../use-projects'
import { useProjectRoles } from '../use-roles'

vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false), demoStorage: {} }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: vi.fn(() => 'tab-1') }))
vi.mock('@/hooks/use-current-user', () => ({ useCurrentUser: vi.fn(() => ({ id: 'user-1' })) }))

const mockApiFetch = vi.mocked(apiFetch)

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={createAppQueryClient()}>{children}</QueryClientProvider>
}

function answer(status: number, body: unknown) {
  mockApiFetch.mockImplementation(async () => new Response(JSON.stringify(body), { status }))
}

describe('queries answered with a 4xx are not retried', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    ['useProjectMembers', () => useProjectMembers('gone')],
    ['useProjectRoles', () => useProjectRoles('gone')],
    ['useProjectDetail', () => useProjectDetail('GONE')],
    ['useMyPermissions', () => useMyPermissions('gone')],
  ])('%s asks once for a deleted project', async (_name, useHook) => {
    answer(404, { error: 'Project not found' })

    const { result } = renderHook(
      () => useHook() as { isError?: boolean; error?: unknown; isLoading: boolean },
      { wrapper },
    )

    // With retries the query would still be pending here (first retry after 1s)
    await waitFor(() => expect(result.current.isLoading).toBe(false), { timeout: 800 })
    expect(mockApiFetch).toHaveBeenCalledTimes(1)
  })

  it('the API data provider reports the status of a failed request', async () => {
    answer(404, { error: 'Project not found' })

    const failure = await new APIDataProvider('tab-1').getProjects().catch((error) => error)

    expect(failure).toBeInstanceOf(HttpError)
    expect(failure.status).toBe(404)
    expect(failure.message).toBe('Project not found')
  })
})
