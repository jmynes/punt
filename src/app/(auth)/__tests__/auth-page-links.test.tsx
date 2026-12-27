import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import LoginPage from '../login/page'
import RegisterPage from '../register/page'

// next/link does not reflect `prefetch` in the DOM, so surface the prop the
// pages pass. Omitted means "prefetch when visible" (the Next.js default).
vi.mock('next/link', () => ({
  default: ({
    href,
    prefetch,
    children,
  }: {
    href: string
    prefetch?: boolean | null
    children: ReactNode
  }) => (
    <a href={href} data-prefetch={String(prefetch ?? 'default')}>
      {children}
    </a>
  ),
}))

vi.mock('@/components/auth/auth-branding', () => ({ AuthBranding: () => null }))
vi.mock('@/components/auth/login-form', () => ({ LoginForm: () => null }))
vi.mock('@/components/auth/register-form', () => ({ RegisterForm: () => null }))

// PUNT-428: these pages sign the user in while their links are still mounted.
// The proxy then redirects the linked auth routes to "/", and a prefetch
// re-issued by router.refresh() asks "/" for a segment it does not have (404).
describe('auth page links do not prefetch', () => {
  it('login page: forgot-password and register links', () => {
    render(<LoginPage />)

    const links = screen.getAllByRole('link')
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/forgot-password',
      '/register',
    ])
    for (const link of links) {
      expect(link).toHaveAttribute('data-prefetch', 'false')
    }
  })

  it('register page: login link', () => {
    render(<RegisterPage />)

    const links = screen.getAllByRole('link')
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['/login'])
    expect(links[0]).toHaveAttribute('data-prefetch', 'false')
  })
})
