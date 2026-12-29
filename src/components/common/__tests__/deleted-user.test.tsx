import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeletedUserRecord } from '@/lib/deleted-user-label'
import { deletedUserText } from '@/lib/deleted-user-label'

// What the signed-in user may know: administrators have the record, others nothing
const known = vi.hoisted(() => ({ record: undefined as { id: string } | undefined }))
vi.mock('@/hooks/queries/use-deleted-users', () => ({
  useDeletedUserRecord: (id: string | null | undefined) =>
    known.record && known.record.id === id ? known.record : undefined,
}))

import { DeletedUserAvatar, DeletedUserName, deletedUserTooltip } from '../deleted-user'

// The tooltip measures its trigger to place itself; jsdom has nothing to measure with
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
)

const JANE = { id: 'user-jane', name: 'Jane Doe' }
const ERASED = { id: 'user-jane', name: null }
const RECORD: DeletedUserRecord = {
  id: 'user-jane',
  name: 'Jane Doe',
  username: 'jane',
  email: 'jane@example.com',
  avatarColor: null,
  joinedAt: '2026-01-05T10:00:00.000Z',
  deletedAt: '2026-06-01T12:00:00.000Z',
  deletedByName: null,
}
const DELETED_ON = new Date(RECORD.deletedAt).toLocaleDateString()

beforeEach(() => {
  known.record = undefined
})

describe('DeletedUserName', () => {
  it('shows the name the user had, muted, italic and with a dotted underline', () => {
    render(<DeletedUserName user={JANE} />)

    const name = screen.getByText('Jane Doe')
    expect(name).toHaveClass('italic', 'text-zinc-500', 'underline', 'decoration-dotted')
    expect(name.className).not.toContain('line-through')
  })

  it('is not a link, and has no literal "(deleted user)" suffix', () => {
    const { container } = render(<DeletedUserName user={JANE} />)

    expect(screen.queryByRole('link')).toBeNull()
    expect(container.querySelector('a')).toBeNull()
    expect(container).toHaveTextContent(/^Jane Doe$/)
  })

  it('says in its accessible name that the user was deleted', () => {
    render(<DeletedUserName user={JANE} />)

    expect(screen.getByRole('button', { name: 'Jane Doe, deleted user' })).toBeInTheDocument()
  })

  it('shows "Deleted user" in a tooltip when hovered', async () => {
    const user = userEvent.setup()
    render(<DeletedUserName user={JANE} />)
    expect(screen.queryByRole('tooltip')).toBeNull()

    await user.hover(screen.getByText('Jane Doe'))

    expect(await screen.findByRole('tooltip')).toHaveTextContent(/^Deleted user$/)
  })

  it('shows the same tooltip when reached with the keyboard', async () => {
    const user = userEvent.setup()
    render(<DeletedUserName user={JANE} />)

    await user.tab()

    expect(screen.getByText('Jane Doe')).toHaveFocus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent(/^Deleted user$/)
  })

  it('tells an administrator who it was: username, email address and date', async () => {
    known.record = RECORD
    const user = userEvent.setup()
    render(<DeletedUserName user={JANE} />)

    await user.hover(screen.getByText('Jane Doe'))

    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      `Deleted user · @jane · jane@example.com · deleted ${DELETED_ON}`,
    )
  })

  it('reads "Deleted user" once the record was erased and the name is gone', async () => {
    const user = userEvent.setup()
    render(<DeletedUserName user={ERASED} />)

    const name = screen.getByRole('button', { name: 'Deleted user' })
    expect(name).toHaveTextContent(/^Deleted user$/)
    expect(name).toHaveClass('italic', 'decoration-dotted')

    await user.hover(name)
    expect(await screen.findByRole('tooltip')).toHaveTextContent(/^Deleted user$/)
  })
})

describe('DeletedUserAvatar', () => {
  it('is the deleted-user icon on a muted background, not initials or a picture', () => {
    const { container } = render(<DeletedUserAvatar user={JANE} className="h-8 w-8" />)

    const avatar = screen.getByRole('img', { name: 'Jane Doe (deleted user)' })
    expect(avatar).toHaveClass('h-8', 'w-8')
    expect(container.querySelector('svg.lucide-user-x')).not.toBeNull()
    expect(container.querySelector('img')).toBeNull()
    expect(avatar).not.toHaveTextContent('JD')
    expect(container.querySelector('[data-slot="avatar-fallback"]')).toHaveClass('bg-zinc-800')
  })

  it('has the size of the smallest avatar unless told otherwise', () => {
    render(<DeletedUserAvatar user={JANE} />)

    expect(screen.getByRole('img', { name: 'Jane Doe (deleted user)' })).toHaveClass('h-6', 'w-6')
  })

  it('shows "Deleted user" in a tooltip when hovered', async () => {
    const user = userEvent.setup()
    render(<DeletedUserAvatar user={JANE} />)

    await user.hover(screen.getByRole('img', { name: 'Jane Doe (deleted user)' }))

    expect(await screen.findByRole('tooltip')).toHaveTextContent(/^Deleted user$/)
  })

  it('shows an administrator the details too', async () => {
    known.record = RECORD
    const user = userEvent.setup()
    render(<DeletedUserAvatar user={JANE} />)

    await user.hover(screen.getByRole('img', { name: 'Jane Doe (deleted user)' }))

    expect(await screen.findByRole('tooltip')).toHaveTextContent('@jane')
  })
})

describe('the words for a deleted user', () => {
  it('keeps the "(deleted user)" suffix where there is no styling', () => {
    expect(deletedUserText({ name: 'Jane Doe' })).toBe('Jane Doe (deleted user)')
    expect(deletedUserText({ name: null })).toBe('Deleted user')
  })

  it('gives everybody the plain tooltip and administrators the details', () => {
    expect(deletedUserTooltip(undefined)).toBe('Deleted user')
    expect(deletedUserTooltip(RECORD)).toBe(
      `Deleted user · @jane · jane@example.com · deleted ${DELETED_ON}`,
    )
    expect(deletedUserTooltip({ ...RECORD, email: null })).toBe(
      `Deleted user · @jane · deleted ${DELETED_ON}`,
    )
  })
})
