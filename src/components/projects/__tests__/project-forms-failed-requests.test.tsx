/**
 * What the project forms do when the server refuses a request.
 *
 * - General settings: a refused save keeps what was typed. The save used to
 *   write the new values to the projects store at once and put the old ones
 *   back when it failed, and the form, which shows the store's project,
 *   followed both steps: back to the old name.
 * - Deleting a project with a wrong password: the dialog shows "Invalid
 *   password" and nothing else happens. The handlers used to throw the error
 *   a second time from a mutation callback, where nobody catches it: an
 *   uncaught "Invalid password" in the page's console.
 *
 * The real mutation hooks and stores; only the data provider is replaced.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDataProvider } from '@/lib/data-provider'
import { showToast } from '@/lib/toast'
import { useProjectsStore } from '@/stores/projects-store'
import { useUIStore } from '@/stores/ui-store'
import { EditProjectDialog } from '../edit-project-dialog'
import { GeneralTab } from '../settings/general-tab'

const { push } = vi.hoisted(() => ({ push: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
}))
vi.mock('@/lib/data-provider', () => ({ getDataProvider: vi.fn() }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: vi.fn(() => 'tab-1') }))
vi.mock('@/hooks/use-permissions', () => ({ useHasPermission: () => true }))
vi.mock('@/lib/toast', () => ({ showToast: { success: vi.fn(), error: vi.fn() } }))
// Stands in for the password dialog: asks for the deletion with a password,
// and shows what the request failed with, as the real dialog does
vi.mock('@/components/profile/reauth-dialog', () => ({
  ReauthDialog: ({
    title,
    onConfirm,
  }: {
    title: string
    onConfirm: (password: string) => Promise<void>
  }) => {
    const [error, setError] = useState<string | null>(null)
    return (
      <div>
        <button
          type="button"
          onClick={() => onConfirm('not-the-password').catch((e: Error) => setError(e.message))}
        >
          {`Confirm with password: ${title}`}
        </button>
        {error && <p role="alert">{error}</p>}
      </div>
    )
  },
}))

const project = {
  id: 'project-id-1',
  name: 'Punt Development',
  key: 'PUNT',
  color: '#f59e0b',
  description: 'The tracker',
}

const provider = {
  getProjects: vi.fn(),
  getProjectDetail: vi.fn(),
  updateProject: vi.fn(),
  deleteProject: vi.fn(),
}

/** The General settings page: the tab shows the project the store holds. */
function GeneralPage() {
  const shown = useProjectsStore((state) => state.getProjectByKey('PUNT'))
  if (!shown) return <p>no project</p>
  return (
    <GeneralTab
      projectId={shown.id}
      project={{
        id: shown.id,
        name: shown.name,
        key: shown.key,
        description: shown.description || null,
        color: shown.color,
      }}
    />
  )
}

function renderWithQuery(ui: React.ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>)
}

/** Rejections nobody handled, as the browser console would report them. */
const unhandled: unknown[] = []
const onUnhandled = (reason: unknown) => {
  unhandled.push(reason)
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

beforeEach(() => {
  vi.clearAllMocks()
  unhandled.length = 0
  process.on('unhandledRejection', onUnhandled)
  provider.getProjects.mockResolvedValue([project])
  provider.getProjectDetail.mockResolvedValue({ ...project, showAddColumnButton: null })
  vi.mocked(getDataProvider).mockReturnValue(provider as never)
  useProjectsStore.setState({ projects: [project as never], isLoading: false, error: null })
  useUIStore.setState({ editProjectOpen: false, editProjectId: null })
})

afterEach(() => {
  process.off('unhandledRejection', onUnhandled)
})

describe('General settings: a save the server refuses', () => {
  it('keeps the name, description and colour that were typed', async () => {
    const user = userEvent.setup()
    provider.updateProject.mockRejectedValue(new Error('Project name is not allowed'))
    renderWithQuery(<GeneralPage />)

    const name = screen.getByLabelText(/Project Name/)
    const description = screen.getByLabelText('Description')
    await user.clear(name)
    await user.type(name, 'A much better name')
    await user.clear(description)
    await user.type(description, 'Typed with care')
    await user.click(screen.getAllByRole('button', { name: 'Save Changes' })[0])

    await waitFor(() => expect(showToast.error).toHaveBeenCalledWith('Project name is not allowed'))
    await settle()
    expect(provider.updateProject).toHaveBeenCalledWith('project-id-1', {
      name: 'A much better name',
      description: 'Typed with care',
      color: '#f59e0b',
    })
    expect(name).toHaveValue('A much better name')
    expect(description).toHaveValue('Typed with care')
    // Still unsaved: the button to try again is there, and the store has the old name
    expect(screen.getAllByRole('button', { name: 'Save Changes' })[0]).toBeEnabled()
    expect(useProjectsStore.getState().getProject('project-id-1')?.name).toBe('Punt Development')
  })

  it('shows the saved values once the server has accepted them', async () => {
    const user = userEvent.setup()
    provider.updateProject.mockResolvedValue({ ...project, name: 'A much better name' })
    renderWithQuery(<GeneralPage />)

    const name = screen.getByLabelText(/Project Name/)
    await user.clear(name)
    await user.type(name, 'A much better name')
    await user.click(screen.getAllByRole('button', { name: 'Save Changes' })[0])

    await waitFor(() => expect(showToast.success).toHaveBeenCalledWith('Project updated'))
    expect(name).toHaveValue('A much better name')
    expect(useProjectsStore.getState().getProject('project-id-1')?.name).toBe('A much better name')
    // Nothing left to save
    expect(screen.getAllByRole('button', { name: 'Save Changes' })[0]).toBeDisabled()
  })
})

describe('deleting a project with a wrong password', () => {
  beforeEach(() => {
    provider.deleteProject.mockRejectedValue(new Error('Invalid password'))
  })

  async function expectRefusalShownOnce() {
    // (`hidden`: an open dialog hides everything beside it from assistive technology)
    expect(await screen.findByRole('alert', { hidden: true })).toHaveTextContent('Invalid password')
    await settle()
    // The dialog has the error; it is not thrown a second time for nobody
    expect(unhandled).toEqual([])
    expect(provider.deleteProject).toHaveBeenCalledWith('project-id-1', {
      confirmPassword: 'not-the-password',
      totpCode: undefined,
      isRecoveryCode: undefined,
    })
    // The project is still there, and so is the page
    expect(useProjectsStore.getState().getProject('project-id-1')).toBeDefined()
    expect(push).not.toHaveBeenCalled()
    expect(showToast.success).not.toHaveBeenCalled()
  }

  it('from the General settings tab: the dialog gets the error, nothing is left uncaught', async () => {
    const user = userEvent.setup()
    renderWithQuery(<GeneralPage />)

    await user.click(screen.getByRole('button', { name: /Confirm with password/, hidden: true }))

    await expectRefusalShownOnce()
  })

  it('from the sidebar edit dialog: the dialog gets the error, and stays open', async () => {
    useUIStore.setState({ editProjectOpen: true, editProjectId: 'project-id-1' })
    renderWithQuery(<EditProjectDialog />)

    // A bare click: the stand-in for the password dialog is rendered beside
    // the open edit dialog, where a real pointer press would count as a click
    // outside it and close it
    fireEvent.click(screen.getByRole('button', { name: /Confirm with password/, hidden: true }))

    await expectRefusalShownOnce()
    expect(useUIStore.getState().editProjectOpen).toBe(true)
  })
})
