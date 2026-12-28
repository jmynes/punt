import { DndContext } from '@dnd-kit/core'
import { describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { render, screen } from '@/__tests__/utils/test-utils'
import { KanbanCard } from '../kanban-card'

// The context menu is a large component of its own; the card only wraps its content in it
vi.mock('../ticket-context-menu', () => ({
  TicketContextMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

function renderCard(ticket = createMockTicket()) {
  return render(
    <DndContext>
      <KanbanCard ticket={ticket} projectKey="PUNT" />
    </DndContext>,
  )
}

describe('KanbanCard', () => {
  it('shows the ticket key', () => {
    renderCard(createMockTicket({ id: 'cmy73v2xr0000twe0niya1vvj', number: 460 }))
    expect(screen.getByText('PUNT-460')).toBeInTheDocument()
  })

  it('shows no number for a ticket the server has not saved yet', () => {
    // The dialog guesses "highest on the board + 1"; the server may assign more
    renderCard(createMockTicket({ id: 'temp-1766000000000', number: 12, title: 'Being created' }))

    expect(screen.getByText('Being created')).toBeInTheDocument()
    expect(screen.getByText('PUNT-…')).toBeInTheDocument()
    expect(screen.queryByText('PUNT-12')).not.toBeInTheDocument()
  })
})
