import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useSystemSettings } from '@/hooks/queries/use-system-settings'
import { BrandingSettingsForm } from '../branding-settings-form'

vi.mock('@/hooks/queries/use-system-settings', () => {
  const mutation = () => ({ mutate: vi.fn(), isPending: false })
  return {
    useSystemSettings: vi.fn(),
    useUpdateSystemSettings: mutation,
    useUploadLogo: mutation,
    useDeleteLogo: mutation,
  }
})

const mockUseSystemSettings = vi.mocked(useSystemSettings)

function mockSettings(overrides: Record<string, unknown> = {}) {
  mockUseSystemSettings.mockReturnValue({
    data: {
      appName: 'Acme Tracker',
      logoMode: 'custom',
      logoUrl: '/uploads/branding/logo-1.webp',
      logoLetter: 'A',
      logoGradientFrom: '#f59e0b',
      logoGradientTo: '#ea580c',
      ...overrides,
    },
    isLoading: false,
    error: null,
  } as never)
}

const getTile = () => screen.getByRole('button', { name: /Custom Image/ })
const getPreview = () => screen.getByTestId('branding-logo-preview')

beforeEach(() => vi.clearAllMocks())

describe('BrandingSettingsForm custom logo', () => {
  it('renders a valid custom logo in the tile and the preview', () => {
    mockSettings()
    render(<BrandingSettingsForm />)

    const tileImg = within(getTile()).getByRole('img', { name: 'Custom logo' })
    expect(tileImg).toHaveAttribute('src', '/uploads/branding/logo-1.webp')
    expect(tileImg).toHaveClass('h-10', 'w-10', 'rounded-lg', 'object-contain')
    expect(getTile().querySelector('.lucide-upload')).toBeNull()

    const previewImg = within(getPreview()).getByRole('img', { name: 'Logo' })
    expect(previewImg).toHaveAttribute('src', '/uploads/branding/logo-1.webp')
    expect(within(getPreview()).queryByRole('img', { name: 'PUNT' })).not.toBeInTheDocument()
  })

  it('shows the upload placeholder icon in the tile when the logo fails to load', () => {
    mockSettings()
    render(<BrandingSettingsForm />)

    fireEvent.error(within(getTile()).getByRole('img', { name: 'Custom logo' }))

    expect(within(getTile()).queryByRole('img')).not.toBeInTheDocument()
    expect(screen.queryByAltText('Custom logo')).not.toBeInTheDocument()
    expect(getTile().querySelector('.lucide-upload')).not.toBeNull()
  })

  it('shows the default PUNT logo in the preview when the logo fails to load', () => {
    mockSettings()
    render(<BrandingSettingsForm />)

    fireEvent.error(within(getPreview()).getByRole('img', { name: 'Logo' }))

    expect(screen.queryByAltText('Logo')).not.toBeInTheDocument()
    expect(within(getPreview()).getByRole('img', { name: 'PUNT' })).toBeInTheDocument()
  })

  it('retries the logo in the tile and the preview when logoUrl changes', () => {
    mockSettings()
    const { rerender } = render(<BrandingSettingsForm />)
    fireEvent.error(within(getTile()).getByRole('img', { name: 'Custom logo' }))
    fireEvent.error(within(getPreview()).getByRole('img', { name: 'Logo' }))

    mockSettings({ logoUrl: '/uploads/branding/logo-2.webp' })
    rerender(<BrandingSettingsForm />)

    expect(within(getTile()).getByRole('img', { name: 'Custom logo' })).toHaveAttribute(
      'src',
      '/uploads/branding/logo-2.webp',
    )
    expect(getTile().querySelector('.lucide-upload')).toBeNull()
    expect(within(getPreview()).getByRole('img', { name: 'Logo' })).toHaveAttribute(
      'src',
      '/uploads/branding/logo-2.webp',
    )
  })

  it('shows the upload placeholder icon when no custom logo is set', () => {
    mockSettings({ logoMode: 'default', logoUrl: null })
    render(<BrandingSettingsForm />)

    expect(within(getTile()).queryByRole('img')).not.toBeInTheDocument()
    expect(getTile().querySelector('.lucide-upload')).not.toBeNull()
  })
})
