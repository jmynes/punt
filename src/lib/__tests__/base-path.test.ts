import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch, assetUrl, setUnauthorizedListener, withBasePath } from '../base-path'

describe('base-path with no NEXT_PUBLIC_BASE_PATH', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok')))
  })
  afterEach(() => vi.restoreAllMocks())

  it('withBasePath returns the path unchanged', () => {
    expect(withBasePath('/api/projects')).toBe('/api/projects')
  })

  it('assetUrl returns the path or undefined for nullish input', () => {
    expect(assetUrl('/uploads/a.webp')).toBe('/uploads/a.webp')
    expect(assetUrl(null)).toBeUndefined()
    expect(assetUrl(undefined)).toBeUndefined()
  })

  it('apiFetch fetches relative paths directly', async () => {
    await apiFetch('/api/projects')
    expect(fetch).toHaveBeenCalledWith('/api/projects', undefined)
  })

  it('apiFetch passes absolute URLs through unchanged', async () => {
    await apiFetch('https://example.com/api')
    expect(fetch).toHaveBeenCalledWith('https://example.com/api', undefined)
  })

  it('apiFetch passes non-string inputs through', async () => {
    const req = new Request('https://example.com/x')
    await apiFetch(req)
    expect(fetch).toHaveBeenCalledWith(req, undefined)
  })
})

describe('apiFetch in demo mode', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'true')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok')))
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it("never sends a request to the app's own API, and names the call in the console", async () => {
    const failure = await apiFetch('/api/projects/ONE', { method: 'PATCH' }).catch((e) => e)

    expect(fetch).not.toHaveBeenCalled()
    expect(failure).toMatchObject({ status: 403, message: 'This is not available in demo mode' })
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('PATCH /api/projects/ONE was not sent'),
    )
  })

  it('refuses an absolute URL of this origin too', async () => {
    await expect(apiFetch(new URL('/api/me', window.location.origin))).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('leaves requests to other servers and to files alone', async () => {
    await apiFetch('https://example.com/api/x')
    await apiFetch('/logo.svg')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(console.error).not.toHaveBeenCalled()
  })
})

describe('base-path with NEXT_PUBLIC_BASE_PATH set', () => {
  // basePath is read into a module-level const at import time, so we reset
  // modules and re-import after stubbing the env.
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('NEXT_PUBLIC_BASE_PATH', '/punt')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok')))
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('prepends the basePath in withBasePath / assetUrl', async () => {
    const mod = await import('../base-path')
    expect(mod.withBasePath('/api/projects')).toBe('/punt/api/projects')
    expect(mod.assetUrl('/uploads/a.webp')).toBe('/punt/uploads/a.webp')
  })

  it('apiFetch prepends the basePath to relative paths', async () => {
    const mod = await import('../base-path')
    await mod.apiFetch('/api/projects')
    expect(fetch).toHaveBeenCalledWith('/punt/api/projects', undefined)
  })
})

describe('apiFetch unauthorized listener', () => {
  const respondWith = (status: number) =>
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => new Response('{}', { status })),
    )
  let listener: ReturnType<typeof vi.fn<(requestPath: string) => void>>

  beforeEach(() => {
    listener = vi.fn()
    setUnauthorizedListener(listener)
  })
  afterEach(() => {
    setUnauthorizedListener(null)
    vi.restoreAllMocks()
  })

  it('reports a 401 with the request path (query string dropped)', async () => {
    respondWith(401)
    await apiFetch('/api/projects/PUNT/tickets?limit=5')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith('/api/projects/PUNT/tickets')
  })

  it('still hands the 401 response back to the caller', async () => {
    respondWith(401)
    const res = await apiFetch('/api/me/password', { method: 'PATCH' })
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({})
  })

  it.each([200, 403, 404, 500])('does not report a %i response', async (status) => {
    respondWith(status)
    await apiFetch('/api/projects')
    expect(listener).not.toHaveBeenCalled()
  })

  it('reports same-origin absolute URLs by their path', async () => {
    respondWith(401)
    await apiFetch(`${window.location.origin}/api/projects/PUNT/columns/c1?moveTicketsTo=c2`)
    expect(listener).toHaveBeenCalledWith('/api/projects/PUNT/columns/c1')
  })

  it('ignores 401s from other origins', async () => {
    respondWith(401)
    await apiFetch('https://api.github.com/user')
    expect(listener).not.toHaveBeenCalled()
  })

  it('does nothing when no listener is registered', async () => {
    setUnauthorizedListener(null)
    respondWith(401)
    await expect(apiFetch('/api/projects')).resolves.toHaveProperty('status', 401)
  })

  it('a throwing listener never breaks the request', async () => {
    respondWith(401)
    listener.mockImplementation(() => {
      throw new Error('listener bug')
    })
    await expect(apiFetch('/api/projects')).resolves.toHaveProperty('status', 401)
  })
})

describe('apiFetch unauthorized listener with NEXT_PUBLIC_BASE_PATH set', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv('NEXT_PUBLIC_BASE_PATH', '/punt')
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => new Response('{}', { status: 401 })),
    )
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('reports app-relative paths (base path stripped)', async () => {
    const mod = await import('../base-path')
    const listener = vi.fn()
    mod.setUnauthorizedListener(listener)

    await mod.apiFetch('/api/projects')
    await mod.apiFetch(`${window.location.origin}/punt/api/auth/check-2fa`)

    expect(listener.mock.calls).toEqual([['/api/projects'], ['/api/auth/check-2fa']])
  })
})
