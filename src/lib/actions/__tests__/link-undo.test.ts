/**
 * Ctrl+Z / Ctrl+Y for ticket links, with the server replaced by a mock fetch:
 * the entry moves to the other stack only when the server carried the step
 * out, returns to its own stack when trying again could work, and is dropped
 * when the server refused for good (PUNT-468 #1).
 */

import type { QueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: () => 'tab-1' }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/lib/toast', () => ({ showToast: { error: vi.fn() } }))
vi.mock('@/lib/undo-toast', () => ({ showUndoRedoToast: vi.fn() }))

import { apiFetch } from '@/lib/base-path'
import { isDemoMode } from '@/lib/demo'
import { showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { type LinkAction, type UndoEntry, useUndoStore } from '@/stores/undo-store'
import {
  redoBulkLinkCreate,
  redoLinkCreate,
  redoLinkDelete,
  redoLinkUpdate,
  undoBulkLinkCreate,
  undoLinkCreate,
  undoLinkDelete,
  undoLinkUpdate,
} from '../link-undo'

const P = 'p1'
const fetchMock = vi.mocked(apiFetch)
const queryClient = { invalidateQueries: vi.fn() } as unknown as QueryClient

const ok = (body: unknown = {}) => new Response(JSON.stringify(body), { status: 200 })
const refused = (status: number, error = 'no') =>
  new Response(JSON.stringify({ error }), { status })
const requests = () =>
  fetchMock.mock.calls.map(([url, init]) => [
    `${init?.method} ${url}`,
    init?.body ? JSON.parse(String(init.body)) : undefined,
  ])

const link = (id: string, target: string): LinkAction => ({
  projectId: P,
  ticketId: 't1',
  ticketKey: 'P-1',
  linkId: id,
  linkType: 'blocks',
  targetTicketId: target,
  targetTicketKey: `P-${target}`,
  direction: 'outward',
})

const stacks = () => {
  const { undoStack, redoStack } = useUndoStore.getState()
  return { undo: undoStack, redo: redoStack }
}
function pop(from: 'undo' | 'redo'): UndoEntry {
  const store = useUndoStore.getState()
  const entry = from === 'undo' ? store.popUndo() : store.popRedo()
  if (!entry) throw new Error(`nothing to ${from}`)
  return entry
}
const linksOf = (entry: UndoEntry) =>
  entry.action.type === 'bulkLinkCreate' ? entry.action.links.map((l) => l.linkId) : []

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(isDemoMode).mockReturnValue(false)
  fetchMock.mockImplementation(async () => ok({ id: 'new-link' }))
  useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
})

describe('a link that was created', () => {
  beforeEach(() => useUndoStore.getState().pushLinkCreate(P, link('l1', '2')))

  it('undo removes it and leaves it to be redone', async () => {
    const entry = pop('undo')

    expect(await undoLinkCreate(entry, queryClient)).toBe(true)

    expect(requests()).toEqual([['DELETE /api/projects/p1/tickets/t1/links/l1', undefined]])
    expect(stacks()).toEqual({ undo: [], redo: [entry] })
    expect(showUndoRedoToast).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({ title: 'Link removed', description: 'P-1 blocks P-2' }),
    )
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['tickets', 'project', P],
    })
  })

  it.each([500, 401, 429])(
    'an undo that failed with %i keeps the entry and says so',
    async (status) => {
      fetchMock.mockResolvedValue(refused(status))
      const entry = pop('undo')

      expect(await undoLinkCreate(entry, queryClient)).toBe(false)

      expect(stacks()).toEqual({ undo: [entry], redo: [] })
      expect(showUndoRedoToast).not.toHaveBeenCalled()
      expect(showToast.error).toHaveBeenCalledWith('Could not undo the link', {
        description: 'The server did not save it. Press Ctrl+Z to try again.',
      })
    },
  )

  it('a link that is gone already counts as removed', async () => {
    fetchMock.mockResolvedValue(refused(404))

    expect(await undoLinkCreate(pop('undo'), queryClient)).toBe(true)

    expect(stacks().redo).toHaveLength(1)
  })

  it('a refusal drops the entry and says it cannot be undone', async () => {
    fetchMock.mockResolvedValue(refused(403, 'Forbidden'))

    expect(await undoLinkCreate(pop('undo'), queryClient)).toBe(false)

    expect(stacks()).toEqual({ undo: [], redo: [] })
    expect(showToast.error).toHaveBeenCalledWith('Could not undo the link', {
      description: 'Forbidden. It can no longer be undone.',
    })
  })

  it('redo creates it again under a new id; a failed redo stays on the redo stack', async () => {
    const entry = pop('undo')
    await undoLinkCreate(entry, queryClient)

    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    expect(await redoLinkCreate(pop('redo'), queryClient)).toBe(false)
    expect(stacks()).toEqual({ undo: [], redo: [entry] })
    expect(showToast.error).toHaveBeenCalledWith('Could not redo the link', {
      description: 'The server did not save it. Press Ctrl+Y to try again.',
    })

    fetchMock.mockResolvedValue(ok({ id: 'l2' }))
    expect(await redoLinkCreate(pop('redo'), queryClient)).toBe(true)
    expect(requests().at(-1)).toEqual([
      'POST /api/projects/p1/tickets/t1/links',
      { linkType: 'blocks', targetTicketId: '2' },
    ])
    expect(stacks().redo).toEqual([])
    expect(stacks().undo[0].action).toMatchObject({ type: 'linkCreate', link: { linkId: 'l2' } })
  })

  it('a redo the server refuses for good (the link exists again) is dropped', async () => {
    await undoLinkCreate(pop('undo'), queryClient)
    fetchMock.mockResolvedValue(refused(409, 'Link already exists'))

    expect(await redoLinkCreate(pop('redo'), queryClient)).toBe(false)

    expect(stacks()).toEqual({ undo: [], redo: [] })
    expect(showToast.error).toHaveBeenCalledWith('Could not redo the link', {
      description: 'Link already exists. It can no longer be redone.',
    })
  })

  it('demo mode sends nothing', async () => {
    vi.mocked(isDemoMode).mockReturnValue(true)

    expect(await undoLinkCreate(pop('undo'), queryClient)).toBe(true)
    expect(await redoLinkCreate(pop('redo'), queryClient)).toBe(true)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(stacks().undo).toHaveLength(1)
  })
})

describe('a link that was removed', () => {
  beforeEach(() => useUndoStore.getState().pushLinkDelete(P, link('l1', '2')))

  it('undo creates it again and remembers its new id for the redo', async () => {
    fetchMock.mockResolvedValue(ok({ id: 'l9' }))

    expect(await undoLinkDelete(pop('undo'), queryClient)).toBe(true)

    expect(stacks().undo).toEqual([])
    expect(stacks().redo[0].action).toMatchObject({ type: 'linkDelete', link: { linkId: 'l9' } })
  })

  it('a failed undo is still the next thing to undo (it used to vanish from both stacks)', async () => {
    fetchMock.mockResolvedValue(refused(500))
    const entry = pop('undo')

    expect(await undoLinkDelete(entry, queryClient)).toBe(false)

    expect(stacks()).toEqual({ undo: [entry], redo: [] })
    expect(showToast.error).toHaveBeenCalledWith('Could not restore the link', {
      description: 'The server did not save it. Press Ctrl+Z to try again.',
    })
  })

  it('redo removes it again; failed, it stays to be redone and leaves no undo entry', async () => {
    fetchMock.mockResolvedValue(ok({ id: 'l9' }))
    await undoLinkDelete(pop('undo'), queryClient)
    const redo = stacks().redo[0]

    fetchMock.mockResolvedValue(refused(500))
    expect(await redoLinkDelete(pop('redo'), queryClient)).toBe(false)
    expect(stacks()).toEqual({ undo: [], redo: [redo] })

    fetchMock.mockResolvedValue(ok())
    expect(await redoLinkDelete(pop('redo'), queryClient)).toBe(true)
    expect(requests().at(-1)).toEqual(['DELETE /api/projects/p1/tickets/t1/links/l9', undefined])
    expect(stacks().undo.map((e) => e.action.type)).toEqual(['linkDelete'])
  })
})

describe('a link whose type was changed', () => {
  beforeEach(() =>
    useUndoStore.getState().pushLinkUpdate(P, link('l1', '2'), 'relates_to', 'blocks'),
  )

  it('undo sets the previous type, redo the new one', async () => {
    const entry = pop('undo')
    expect(await undoLinkUpdate(entry, queryClient)).toBe(true)
    expect(requests()).toEqual([
      ['PATCH /api/projects/p1/tickets/t1/links/l1', { linkType: 'relates_to' }],
    ])
    expect(stacks()).toEqual({ undo: [], redo: [entry] })

    expect(await redoLinkUpdate(pop('redo'), queryClient)).toBe(true)
    expect(requests().at(-1)).toEqual([
      'PATCH /api/projects/p1/tickets/t1/links/l1',
      { linkType: 'blocks' },
    ])
    expect(stacks().undo.map((e) => e.action.type)).toEqual(['linkUpdate'])
  })

  it('failures keep the entry on its own stack; a link that is gone drops it', async () => {
    const entry = pop('undo')
    fetchMock.mockResolvedValue(refused(502))
    expect(await undoLinkUpdate(entry, queryClient)).toBe(false)
    expect(stacks()).toEqual({ undo: [entry], redo: [] })

    fetchMock.mockResolvedValue(refused(404, 'Link not found'))
    expect(await undoLinkUpdate(pop('undo'), queryClient)).toBe(false)
    expect(stacks()).toEqual({ undo: [], redo: [] })
    expect(showToast.error).toHaveBeenLastCalledWith('Could not undo the link type change', {
      description: 'Link not found. It can no longer be undone.',
    })

    useUndoStore.getState().pushRedo(entry)
    fetchMock.mockResolvedValue(refused(500))
    expect(await redoLinkUpdate(pop('redo'), queryClient)).toBe(false)
    expect(stacks()).toEqual({ undo: [], redo: [entry] })
  })
})

describe('several links created at once', () => {
  beforeEach(() =>
    useUndoStore
      .getState()
      .pushBulkLinkCreate(P, [link('l1', '2'), link('l2', '3'), link('l3', '4')]),
  )

  /** Answer by the link the request names. */
  function answerBy(byLink: Record<string, () => Response>) {
    fetchMock.mockImplementation(async (url, init) => {
      const key =
        init?.method === 'DELETE'
          ? String(url).split('/').at(-1)
          : JSON.parse(String(init?.body)).targetTicketId
      return (byLink[key ?? ''] ?? (() => ok({ id: `new-${key}` })))()
    })
  }

  it('undo removes them all', async () => {
    expect(await undoBulkLinkCreate(pop('undo'), queryClient)).toBe(true)

    expect(requests()).toHaveLength(3)
    expect(stacks().undo).toEqual([])
    expect(linksOf(stacks().redo[0])).toEqual(['l1', 'l2', 'l3'])
  })

  it('what was removed can be redone, what failed stays to be undone, what was refused is dropped', async () => {
    answerBy({ l2: () => refused(500), l3: () => refused(403, 'Forbidden') })

    expect(await undoBulkLinkCreate(pop('undo'), queryClient)).toBe(false)

    expect(linksOf(stacks().redo[0])).toEqual(['l1'])
    expect(linksOf(stacks().undo[0])).toEqual(['l2'])
    expect(showToast.error).toHaveBeenCalledWith('2 links could not be removed', {
      description: 'The server did not save it. Press Ctrl+Z to try again.',
    })
  })

  it('when every failure is final nothing stays to be undone', async () => {
    answerBy({ l1: () => refused(403, 'Forbidden') })

    await undoBulkLinkCreate(pop('undo'), queryClient)

    expect(stacks().undo).toEqual([])
    expect(showToast.error).toHaveBeenCalledWith('1 link could not be removed', {
      description: 'Forbidden. It can no longer be undone.',
    })
  })

  it('redo creates them again with their new ids; the failed ones stay to be redone', async () => {
    await undoBulkLinkCreate(pop('undo'), queryClient)
    answerBy({ '3': () => refused(500) })

    expect(await redoBulkLinkCreate(pop('redo'), queryClient)).toBe(false)

    expect(linksOf(stacks().undo[0])).toEqual(['new-2', 'new-4'])
    expect(linksOf(stacks().redo[0])).toEqual(['l2'])
    expect(showToast.error).toHaveBeenCalledWith('1 link could not be re-created', {
      description: 'The server did not save it. Press Ctrl+Y to try again.',
    })
  })
})

describe('an entry of another type', () => {
  it('is left alone', async () => {
    useUndoStore.getState().pushLinkUpdate(P, link('l1', '2'), 'relates_to', 'blocks')
    const update = pop('undo')
    useUndoStore.getState().pushLinkCreate(P, link('l1', '2'))
    const create = pop('undo')

    for (const step of [undoLinkCreate, redoLinkCreate, undoLinkDelete, redoLinkDelete]) {
      expect(await step(update)).toBe(false)
    }
    for (const step of [undoLinkUpdate, redoLinkUpdate, undoBulkLinkCreate, redoBulkLinkCreate]) {
      expect(await step(create)).toBe(false)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
