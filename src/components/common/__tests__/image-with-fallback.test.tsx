import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ImageWithFallback } from '../image-with-fallback'

const fallback = <span data-testid="fallback">fallback</span>

describe('ImageWithFallback', () => {
  it('renders the image and no fallback while the image has not failed', () => {
    render(<ImageWithFallback src="/a.png" alt="Logo" className="h-10" fallback={fallback} />)

    const img = screen.getByRole('img', { name: 'Logo' })
    expect(img).toHaveAttribute('src', '/a.png')
    expect(img).toHaveClass('h-10')
    expect(screen.queryByTestId('fallback')).not.toBeInTheDocument()
  })

  it('replaces the image with the fallback when it fails to load', () => {
    render(<ImageWithFallback src="/missing.png" alt="Logo" fallback={fallback} />)

    fireEvent.error(screen.getByRole('img', { name: 'Logo' }))

    expect(screen.getByTestId('fallback')).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(screen.queryByAltText('Logo')).not.toBeInTheDocument()
  })

  it('retries the image when src changes after a failure', () => {
    const { rerender } = render(
      <ImageWithFallback src="/missing.png" alt="Logo" fallback={fallback} />,
    )
    fireEvent.error(screen.getByRole('img', { name: 'Logo' }))
    expect(screen.getByTestId('fallback')).toBeInTheDocument()

    rerender(<ImageWithFallback src="/new.png" alt="Logo" fallback={fallback} />)

    expect(screen.getByRole('img', { name: 'Logo' })).toHaveAttribute('src', '/new.png')
    expect(screen.queryByTestId('fallback')).not.toBeInTheDocument()
  })

  it('still calls a caller-supplied onError handler', () => {
    const onError = vi.fn()
    render(
      <ImageWithFallback src="/missing.png" alt="Logo" fallback={fallback} onError={onError} />,
    )

    fireEvent.error(screen.getByRole('img', { name: 'Logo' }))

    expect(onError).toHaveBeenCalledTimes(1)
  })
})
