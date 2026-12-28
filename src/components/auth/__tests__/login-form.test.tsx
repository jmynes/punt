import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useBacklogStore } from '@/stores/backlog-store'
import { useBoardStore } from '@/stores/board-store'
import { LoginForm } from '../login-form'

vi.mock('next-auth/react', () => ({ signIn: vi.fn() }))
vi.mock('@/lib/base-path', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/base-path')>()),
  apiFetch: vi.fn(async () => new Response(JSON.stringify({ hasUsers: true }))),
}))

describe('LoginForm', () => {
  beforeEach(() => {
    useBoardStore.setState({ projects: { p1: [] }, _hasHydrated: true })
    useBacklogStore.setState({ backlogOrder: { p1: ['t1'] } })
  })

  it('clears project data left in this browser by the previous session', () => {
    // Every way out of a session ends here (log out, rejected session, wiped
    // database, expired cookie), so this is the one place that catches them all.
    render(<LoginForm />)

    expect(screen.getByLabelText(/username/i)).toBeInTheDocument()
    expect(useBoardStore.getState().projects).toEqual({})
    expect(useBacklogStore.getState().backlogOrder).toEqual({})
  })
})
