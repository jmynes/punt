import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { BrandingSettings } from '@/lib/branding'
import { BrandingLogo } from '../branding-logo'

const customBranding: BrandingSettings = {
  appName: 'Acme Tracker',
  logoMode: 'custom',
  logoUrl: '/uploads/branding/logo-1.webp',
  logoLetter: 'A',
  logoGradientFrom: '#f59e0b',
  logoGradientTo: '#ea580c',
}

describe('BrandingLogo', () => {
  it('renders the custom logo image when it is available', () => {
    render(<BrandingLogo branding={customBranding} size="sm" />)

    const img = screen.getByRole('img', { name: 'Acme Tracker' })
    expect(img.tagName).toBe('IMG')
    expect(img).toHaveAttribute('src', '/uploads/branding/logo-1.webp')
    expect(img).toHaveClass('invisible')

    fireEvent.load(img)

    expect(img).not.toHaveClass('invisible')
    expect(screen.queryByRole('img', { name: 'PUNT' })).not.toBeInTheDocument()
  })

  it('falls back to the default PUNT logo when the custom logo fails to load', () => {
    render(<BrandingLogo branding={customBranding} size="sm" />)

    fireEvent.error(screen.getByRole('img', { name: 'Acme Tracker' }))

    expect(screen.queryByAltText('Acme Tracker')).not.toBeInTheDocument()
    const fallback = screen.getByRole('img', { name: 'PUNT' })
    expect(fallback.tagName.toLowerCase()).toBe('svg')
    expect(fallback).toHaveClass('h-8', 'w-8')
  })

  it('retries the custom logo when logoUrl changes after a failure', () => {
    const { rerender } = render(<BrandingLogo branding={customBranding} size="lg" />)
    fireEvent.error(screen.getByRole('img', { name: 'Acme Tracker' }))
    expect(screen.getByRole('img', { name: 'PUNT' })).toBeInTheDocument()

    rerender(
      <BrandingLogo
        branding={{ ...customBranding, logoUrl: '/uploads/branding/logo-2.webp' }}
        size="lg"
      />,
    )

    expect(screen.getByRole('img', { name: 'Acme Tracker' })).toHaveAttribute(
      'src',
      '/uploads/branding/logo-2.webp',
    )
    expect(screen.queryByRole('img', { name: 'PUNT' })).not.toBeInTheDocument()
  })
})
