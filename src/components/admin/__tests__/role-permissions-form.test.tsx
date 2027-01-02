/**
 * The default roles of new projects (Admin > Roles): the Owner role keeps its
 * name, as the server requires.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/base-path'
import { getDefaultRoleSettings } from '@/lib/permissions/default-role-settings'
import { RolePermissionsForm } from '../role-permissions-form'

vi.mock('@/lib/base-path', () => ({
  apiFetch: vi.fn(),
  withBasePath: (path: string) => path,
  assetUrl: (path: string) => path,
}))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: () => 'tab-1' }))

beforeEach(() => {
  vi.mocked(apiFetch).mockResolvedValue(
    new Response(JSON.stringify({ roleSettings: getDefaultRoleSettings(), customRoles: [] })),
  )
})

describe('RolePermissionsForm', () => {
  it('offers to rename Admin, not Owner', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RolePermissionsForm />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(screen.getAllByText('Owner').length).toBeGreaterThan(1))
    const nameField = () => screen.queryByPlaceholderText('Role name...')
    // The Owner role is selected first: its name is text, not a field
    expect(nameField()).toBeNull()

    fireEvent.click(screen.getAllByText('Admin')[0])
    expect(nameField()).toHaveValue('Admin')
  })
})
