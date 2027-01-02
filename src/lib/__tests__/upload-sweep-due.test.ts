/**
 * When the sweep of unreferenced uploads runs: after a request, at most once
 * an hour, and never so that the request notices a failure.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(async () => []),
  queryRaw: vi.fn(async () => []),
  demo: false,
}))

vi.mock('@/lib/db', () => ({
  db: { upload: { findMany: mocks.findMany }, $queryRaw: mocks.queryRaw },
}))
vi.mock('@/lib/demo/demo-config', () => ({ isDemoMode: () => mocks.demo }))

const HOUR = 60 * 60 * 1000
let sweepUploadsIfDue: () => void

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date('2027-01-02T00:00:00Z') })
  vi.resetModules()
  mocks.findMany.mockClear()
  mocks.demo = false
  sweepUploadsIfDue = (await import('@/lib/upload-sweep')).sweepUploadsIfDue
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** The sweeps started so far (each one begins by reading the marked rows). */
async function sweeps() {
  await vi.advanceTimersByTimeAsync(0)
  return mocks.findMany.mock.calls.filter(([query]: unknown[]) =>
    JSON.stringify(query).includes('"not":null'),
  ).length
}

describe('sweepUploadsIfDue', () => {
  it('sweeps at the first request of a process, then once an hour', async () => {
    sweepUploadsIfDue()
    sweepUploadsIfDue()
    expect(await sweeps()).toBe(1)

    vi.advanceTimersByTime(HOUR - 1000)
    sweepUploadsIfDue()
    expect(await sweeps()).toBe(1)

    vi.advanceTimersByTime(1000)
    sweepUploadsIfDue()
    expect(await sweeps()).toBe(2)
  })

  it('reports a failed sweep in the server log and nowhere else', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.findMany.mockRejectedValueOnce(new Error('database is down'))

    expect(() => sweepUploadsIfDue()).not.toThrow()
    await sweeps()

    expect(error).toHaveBeenCalledOnce()
  })

  it('does nothing in demo mode, which has no server-side files', async () => {
    mocks.demo = true
    sweepUploadsIfDue()
    expect(await sweeps()).toBe(0)
  })
})
