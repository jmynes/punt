/**
 * The summary shown before an export: it says whether the backup will be
 * encrypted, and what an unencrypted one gives away.
 */

import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { DatabaseExportDialog } from '../database-export-dialog'

vi.mock('@/hooks/queries/use-database-backup', () => ({
  useDatabaseStats: () => ({ data: { users: 3, projects: 1, tickets: 5 }, isLoading: false }),
  useExportDatabase: () => ({ mutateAsync: vi.fn(), isPending: false }),
}))
vi.mock('@/components/profile/reauth-dialog', () => ({ ReauthDialog: () => null }))

const renderSummary = (password?: string) =>
  render(
    <DatabaseExportDialog
      open
      onOpenChange={() => {}}
      onComplete={() => {}}
      exportOptions={{ password, includeAttachments: true, includeAvatars: true }}
    />,
  )

describe('the export summary', () => {
  it('says that an export with a password is encrypted', () => {
    renderSummary('a backup password')

    expect(screen.getByText('Encrypted with password')).toBeInTheDocument()
    expect(screen.queryByTestId('export-summary-plain-warning')).toBeNull()
  })

  it('says what an export without a password leaves readable', () => {
    renderSummary()

    expect(screen.getByText('Not encrypted')).toBeInTheDocument()
    expect(screen.getByTestId('export-summary-plain-warning')).toHaveTextContent(
      /password hash.*readable/,
    )
  })

  it('says that the files of the archive are not encrypted by the password', () => {
    renderSummary('a backup password')

    expect(screen.getByText(/Files in the ZIP are not encrypted/)).toBeInTheDocument()
  })
})
