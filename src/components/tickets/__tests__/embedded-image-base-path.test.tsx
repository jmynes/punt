/**
 * Images embedded in descriptions and comments under a base path.
 *
 * The text stores an uploaded image by its app-relative URL
 * (`/uploads/<name>`), so it survives a move to another address. With
 * NEXT_PUBLIC_BASE_PATH set, the browser has to request it with the base path
 * in front; the stored text must stay as it is.
 */

import { render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}))

// Each test loads the editor again, built with its own base path
vi.setConfig({ testTimeout: 120_000 })
const WAIT = { timeout: 30_000 }

const UPLOAD = '/uploads/shot-1700000000000-aaaaaa.png'
const MARKDOWN = `Before\n\n![shot](${UPLOAD})\n\nAfter`

/** The editor shows an image once it has loaded; jsdom loads none. */
class LoadedImage {
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  set src(_value: string) {
    queueMicrotask(() => this.onload?.())
  }
}

beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal('Image', LoadedImage)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const imageSources = (container: HTMLElement) =>
  [...container.querySelectorAll('img')].map((img) => img.getAttribute('src'))

describe.each([
  ['under the base path /punt', '/punt', `/punt${UPLOAD}`],
  ['without a base path', '', UPLOAD],
])('%s', (_name, basePath, expected) => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_BASE_PATH', basePath)
  })

  it('a rendered description or comment requests an embedded upload from the right URL', async () => {
    const { MarkdownViewer } = await import('../markdown-viewer')

    const { container } = render(<MarkdownViewer markdown={MARKDOWN} />)

    await waitFor(() => expect(imageSources(container)).toEqual([expected]), WAIT)
  })

  it('the editor shows it from the same URL and keeps the stored text unchanged', async () => {
    const { DescriptionEditor } = await import('../description-editor')
    const onChange = vi.fn()

    const { container } = render(<DescriptionEditor markdown={MARKDOWN} onChange={onChange} />)

    await waitFor(() => expect(imageSources(container)).toContain(expected), WAIT)
    // Nothing the editor reports back carries the base path
    for (const [markdown] of onChange.mock.calls) {
      expect(markdown).not.toContain('/punt/uploads/')
    }
    expect(container.textContent).toContain('Before')
  })
})

describe('an image from another site', () => {
  it('is requested from its own URL under a base path', async () => {
    vi.stubEnv('NEXT_PUBLIC_BASE_PATH', '/punt')
    const { MarkdownViewer } = await import('../markdown-viewer')

    const { container } = render(
      <MarkdownViewer markdown="![logo](https://example.com/uploads/logo.png)" />,
    )

    await waitFor(
      () => expect(imageSources(container)).toEqual(['https://example.com/uploads/logo.png']),
      WAIT,
    )
  })
})
