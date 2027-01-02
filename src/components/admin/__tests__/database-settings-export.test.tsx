/**
 * The export form of Admin > Database: a backup is encrypted unless the
 * admin chooses otherwise, and the form says what a backup contains.
 *
 * A backup has to hold every account's password hash (nobody could sign in
 * after a restore without it). The form used to offer the password as
 * optional ("Leave empty to skip") and said nothing about that.
 */

import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useDatabaseStats } from '@/hooks/queries/use-database-backup'
import { DatabaseSettings } from '../database-settings'

vi.mock('@/hooks/queries/use-database-backup', () => ({
  useDatabaseStats: vi.fn(),
  useExportEstimate: () => ({ data: undefined }),
  checkIfExportEncrypted: () => false,
  fileToBase64: async () => '',
  isZipContent: () => false,
}))

/** What the export form hands to the confirmation dialog when it is submitted. */
const exportDialog = vi.hoisted(() => ({
  props: null as null | { open: boolean; exportOptions: Record<string, unknown> },
}))

vi.mock('../database-export-dialog', () => ({
  DatabaseExportDialog: (props: { open: boolean; exportOptions: Record<string, unknown> }) => {
    exportDialog.props = props
    return null
  },
}))
vi.mock('../database-import-dialog', () => ({ DatabaseImportDialog: () => null }))
vi.mock('../database-wipe-dialog', () => ({ DatabaseWipeDialog: () => null }))
vi.mock('../database-wipe-projects-dialog', () => ({ DatabaseWipeProjectsDialog: () => null }))

// The checkbox (Radix) measures itself; jsdom has nothing to measure with
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
)

function mockStats(usersWithTotp = 0) {
  vi.mocked(useDatabaseStats).mockReturnValue({ data: { users: 3, usersWithTotp } } as never)
}

const exportButton = () => screen.getByRole('button', { name: 'Export Database' })
const passwordField = () => screen.getByLabelText('Password')
const confirmField = () => screen.getByLabelText('Confirm Password')
const plainChoice = () => screen.getByRole('checkbox', { name: /Export without encryption/ })
const warning = () => screen.getByTestId('export-contents-warning')
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } })

const WARNING = /password hash/

beforeEach(() => {
  vi.clearAllMocks()
  exportDialog.props = null
  mockStats()
})

describe('the export form', () => {
  it('asks for an encryption password by default', () => {
    render(<DatabaseSettings />)

    expect(plainChoice()).not.toBeChecked()
    expect(passwordField()).toBeRequired()
    expect(confirmField()).toBeRequired()
    // Nothing can be exported yet: there is no password
    expect(exportButton()).toBeDisabled()
    expect(screen.queryByPlaceholderText('Leave empty to skip')).toBeNull()
  })

  it('exports encrypted once the password is entered twice', () => {
    render(<DatabaseSettings />)

    type(passwordField(), 'a backup password')
    expect(exportButton()).toBeDisabled()
    type(confirmField(), 'a backup passw0rd')
    expect(exportButton()).toBeDisabled()
    type(confirmField(), 'a backup password')
    expect(exportButton()).toBeEnabled()

    fireEvent.click(exportButton())

    expect(exportDialog.props?.open).toBe(true)
    expect(exportDialog.props?.exportOptions.password).toBe('a backup password')
  })

  it('exports without a password only after that was chosen', () => {
    render(<DatabaseSettings />)
    expect(exportButton()).toBeDisabled()

    fireEvent.click(plainChoice())

    expect(plainChoice()).toBeChecked()
    expect(screen.queryByLabelText('Password')).toBeNull()
    expect(exportButton()).toBeEnabled()

    fireEvent.click(exportButton())

    expect(exportDialog.props?.open).toBe(true)
    expect(exportDialog.props?.exportOptions.password).toBeUndefined()
  })

  it('does not send a password typed before the plain export was chosen', () => {
    render(<DatabaseSettings />)
    type(passwordField(), 'typed and abandoned')

    fireEvent.click(plainChoice())
    fireEvent.click(exportButton())

    expect(exportDialog.props?.exportOptions.password).toBeUndefined()

    // Back to encryption: the field is empty again, and required
    fireEvent.click(plainChoice())
    expect(passwordField()).toHaveValue('')
    expect(exportButton()).toBeDisabled()
  })

  it('says what a backup contains, encrypted or not', () => {
    render(<DatabaseSettings />)

    expect(warning()).toHaveTextContent(WARNING)
    expect(warning()).toHaveTextContent(/email address/)
    expect(warning()).toHaveTextContent(/API keys/)

    fireEvent.click(plainChoice())

    expect(warning()).toHaveTextContent(WARNING)
    // And what choosing it means
    expect(screen.getByTestId('export-plain-warning')).toHaveTextContent(/anyone who has the file/)
  })

  it('does not offer a plain export when accounts have 2FA', () => {
    mockStats(2)
    render(<DatabaseSettings />)

    expect(screen.queryByRole('checkbox', { name: /Export without encryption/ })).toBeNull()
    expect(passwordField()).toBeRequired()
    expect(exportButton()).toBeDisabled()
    expect(warning()).toHaveTextContent(WARNING)
  })

  it('says that the password does not encrypt the files of the archive', () => {
    render(<DatabaseSettings />)

    expect(screen.getByTestId('export-files-note')).toHaveTextContent(
      /files .* are stored in the ZIP as they are/i,
    )
  })
})
