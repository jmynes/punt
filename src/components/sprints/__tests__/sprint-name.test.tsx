import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { SprintName } from '../sprint-name'

describe('SprintName', () => {
  it('shows the number beside a custom name', () => {
    render(<SprintName sprint={{ name: 'Jira Inspiration', number: 12 }} />)

    expect(screen.getByText('Jira Inspiration')).toBeInTheDocument()
    expect(screen.getByText('#12')).toBeInTheDocument()
  })

  it('describes the number for screen readers', () => {
    render(<SprintName sprint={{ name: 'Jira Inspiration', number: 12 }} />)

    expect(screen.getByText('#12')).toHaveAttribute('aria-label', 'Sprint number 12')
  })

  it('shows only the name when it already is "Sprint N"', () => {
    render(<SprintName sprint={{ name: 'Sprint 12', number: 12 }} />)

    expect(screen.getByText('Sprint 12')).toBeInTheDocument()
    expect(screen.queryByText('#12')).not.toBeInTheDocument()
  })

  it('shows only the name for a sprint without a number', () => {
    render(<SprintName sprint={{ name: 'Legacy', number: null }} />)

    expect(screen.getByText('Legacy')).toBeInTheDocument()
    expect(screen.queryByText(/#/)).not.toBeInTheDocument()
  })

  it('keeps the number visible when a long name is truncated', () => {
    render(<SprintName sprint={{ name: 'A very long sprint name', number: 3 }} />)

    // The name may shrink and truncate; the number must not
    expect(screen.getByText('A very long sprint name')).toHaveClass('truncate')
    expect(screen.getByText('#3')).toHaveClass('shrink-0')
  })
})
