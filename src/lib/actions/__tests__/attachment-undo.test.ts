import { QueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/base-path'
import { isDemoMode } from '@/lib/demo'
import { showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { type AttachmentAction, useUndoStore } from '@/stores/undo-store'
import {
  deleteAttachments,
  redoAttachmentAdd,
  redoAttachmentDelete,
  undoAttachmentAdd,
  undoAttachmentDelete,
} from '../attachment-undo'

vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: vi.fn(() => 'tab-1') }))
vi.mock('@/hooks/queries/use-attachments', () => ({
  attachmentKeys: {
    forTicket: (projectId: string, ticketId: string) => ['attachments', projectId, ticketId],
  },
}))
vi.mock('@/hooks/queries/use-tickets', () => ({
  ticketKeys: { byProject: (projectId: string) => ['tickets', 'project', projectId] },
}))
vi.mock('@/lib/toast', () => ({
  showToast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), dismiss: vi.fn() },
  rawToast: { dismiss: vi.fn() },
}))
vi.mock('@/lib/undo-toast', () => ({ showUndoRedoToast: vi.fn() }))

const mockFetch = vi.mocked(apiFetch)
const PROJECT = 'PUNT'

const item = (id: string, ticketId = 't1', extra: Partial<AttachmentAction> = {}) =>
  ({
    projectId: PROJECT,
    ticketId,
    ticketKey: ticketId === 't1' ? 'PUNT-1' : 'PUNT-2',
    attachment: {
      id,
      filename: `${id}-1700000000000-abc123.png`,
      originalName: `${id}.png`,
      mimetype: 'image/png',
      size: 10,
      url: `/uploads/${id}-1700000000000-abc123.png`,
    },
    ...extra,
  }) satisfies AttachmentAction

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** The requests made, as `[method, path, parsed body]`. */
const requests = () =>
  mockFetch.mock.calls.map(([url, init]) => [
    init?.method ?? 'GET',
    url,
    typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
  ])

/**
 * A server that removes what it is asked to and issues a token per removal,
 * and restores from tokens.
 */
function server({ refuse = {} as Record<string, [number, string]> } = {}) {
  let issued = 0
  mockFetch.mockImplementation(async (url, init) => {
    const refusal = Object.entries(refuse).find(([part]) => String(url).includes(part))
    if (refusal) return json({ error: refusal[1][1] }, refusal[1][0])
    if (init?.method === 'DELETE') {
      return json({ success: true, undoToken: `token-${++issued}-${String(url).split('/').pop()}` })
    }
    return json({ attachments: [], alreadyRestored: [] })
  })
}

const stacks = () => {
  const { undoStack, redoStack } = useUndoStore.getState()
  return { undoStack, redoStack }
}

const attachmentsOf = (entry: { action: { type: string } } | undefined) =>
  (entry?.action as { attachments?: AttachmentAction[] } | undefined)?.attachments ?? []

function popUndo() {
  const entry = useUndoStore.getState().popUndo()
  if (!entry) throw new Error('expected an undo entry')
  return entry
}

function popRedo() {
  const entry = useUndoStore.getState().popRedo()
  if (!entry) throw new Error('expected a redo entry')
  return entry
}

let queryClient: QueryClient

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'debug').mockImplementation(() => {})
  vi.mocked(isDemoMode).mockReturnValue(false)
  useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
  queryClient = new QueryClient()
  server()
})

describe('deleteAttachments', () => {
  it('removes on the server and leaves an undo entry made of the tokens it answered with', async () => {
    const result = await deleteAttachments(PROJECT, [item('a'), item('b')], queryClient)

    expect(requests()).toEqual([
      ['DELETE', '/api/projects/PUNT/tickets/t1/attachments/a', undefined],
      ['DELETE', '/api/projects/PUNT/tickets/t1/attachments/b', undefined],
    ])
    expect(result.failed).toEqual([])
    const { undoStack } = stacks()
    expect(undoStack).toHaveLength(1)
    expect(undoStack[0].action.type).toBe('attachmentDelete')
    expect(attachmentsOf(undoStack[0]).map((a) => [a.attachment.id, a.undoToken])).toEqual([
      ['a', 'token-1-a'],
      ['b', 'token-2-b'],
    ])
    expect(showUndoRedoToast).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({ title: '2 attachments removed', description: 'PUNT-1' }),
    )
  })

  it('holds the undo lock until the server has answered: there is nothing to undo before', async () => {
    let answer!: (response: Response) => void
    mockFetch.mockImplementation(() => new Promise((resolve) => (answer = resolve)))

    const pending = deleteAttachments(PROJECT, [item('a')], queryClient)

    // A Ctrl+Z pressed now would undo whatever came before the removal
    expect(useUndoStore.getState().isProcessing).toBe(true)
    expect(stacks().undoStack).toHaveLength(0)

    answer(json({ success: true, undoToken: 'token-a' }))
    await pending

    expect(useUndoStore.getState().isProcessing).toBe(false)
    expect(attachmentsOf(stacks().undoStack[0])[0].undoToken).toBe('token-a')
  })

  it('reports what the server did not remove and leaves no undo entry for it', async () => {
    server({ refuse: { '/attachments/b': [403, 'Forbidden: not yours'] } })

    const result = await deleteAttachments(PROJECT, [item('a'), item('b')], queryClient)

    expect(result.done.map((a) => a.attachment.id)).toEqual(['a'])
    expect(result.failed.map((a) => a.attachment.id)).toEqual(['b'])
    expect(attachmentsOf(stacks().undoStack[0]).map((a) => a.attachment.id)).toEqual(['a'])
    expect(showToast.error).toHaveBeenCalledWith('Failed to remove attachment', {
      description: 'Forbidden: not yours',
    })
    expect(useUndoStore.getState().isProcessing).toBe(false)
  })

  it('refreshes the attachments of the ticket and the ticket list', async () => {
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')

    await deleteAttachments(PROJECT, [item('a')], queryClient)

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['attachments', PROJECT, 't1'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['tickets', 'project', PROJECT] })
  })
})

describe('undoAttachmentDelete', () => {
  const deleted = () => {
    useUndoStore
      .getState()
      .pushAttachmentDelete(PROJECT, [
        item('a', 't1', { undoToken: 'token-a' }),
        item('b', 't1', { undoToken: 'token-b' }),
        item('c', 't2', { undoToken: 'token-c' }),
      ])
    return popUndo()
  }

  it('sends the undo tokens and nothing else: the server puts back what it removed', async () => {
    await undoAttachmentDelete(deleted(), queryClient)

    // One request per ticket. No file name, address, size or type: the old
    // undo attached the file anew from those, as a different attachment.
    expect(requests()).toEqual([
      [
        'POST',
        '/api/projects/PUNT/tickets/t1/attachments/restore',
        { undoTokens: ['token-a', 'token-b'] },
      ],
      ['POST', '/api/projects/PUNT/tickets/t2/attachments/restore', { undoTokens: ['token-c'] }],
    ])
  })

  it('leaves a redo entry for the restored attachments, without the spent tokens', async () => {
    await undoAttachmentDelete(deleted(), queryClient)

    const { undoStack, redoStack } = stacks()
    expect(undoStack).toHaveLength(0)
    expect(redoStack).toHaveLength(1)
    expect(redoStack[0].action.type).toBe('attachmentDelete')
    expect(attachmentsOf(redoStack[0]).map((a) => [a.attachment.id, a.undoToken])).toEqual([
      ['a', undefined],
      ['b', undefined],
      ['c', undefined],
    ])
    expect(showToast.error).not.toHaveBeenCalled()
  })

  it('keeps the undo for what could not be restored because the server could not be reached', async () => {
    mockFetch.mockImplementation(async (url) => {
      if (String(url).includes('/t2/')) throw new TypeError('Failed to fetch')
      return json({ attachments: [], alreadyRestored: [] })
    })

    await undoAttachmentDelete(deleted(), queryClient)

    const { undoStack, redoStack } = stacks()
    // Still removed, with its token: Ctrl+Z tries again
    expect(attachmentsOf(undoStack[0]).map((a) => [a.attachment.id, a.undoToken])).toEqual([
      ['c', 'token-c'],
    ])
    expect(attachmentsOf(redoStack[0]).map((a) => a.attachment.id)).toEqual(['a', 'b'])
    expect(showToast.error).toHaveBeenCalledWith('Attachment could not be restored', {
      description: 'Press Ctrl+Z to try again.',
    })
  })

  it('drops the undo when the server refuses it for good, and says why', async () => {
    server({ refuse: { '/restore': [410, 'This undo has already been used'] } })

    await undoAttachmentDelete(deleted(), queryClient)

    expect(stacks()).toEqual({ undoStack: [], redoStack: [] })
    expect(showToast.error).toHaveBeenCalledWith('3 attachments could not be restored', {
      description: 'This undo has already been used. It can no longer be undone.',
    })
  })

  it('asks for nothing when the removal left no token to restore from', async () => {
    useUndoStore.getState().pushAttachmentDelete(PROJECT, [item('a', 't1', { undoToken: null })])

    await undoAttachmentDelete(popUndo(), queryClient)

    expect(mockFetch).not.toHaveBeenCalled()
    expect(stacks()).toEqual({ undoStack: [], redoStack: [] })
    expect(showToast.error).toHaveBeenCalledWith('Attachment could not be restored', {
      description: 'The server kept nothing to bring them back from. It can no longer be undone.',
    })
  })
})

describe('redoAttachmentDelete', () => {
  it('removes the attachments again and keeps the fresh tokens for the next undo', async () => {
    useUndoStore.getState().pushAttachmentDelete(PROJECT, [item('a', 't1', { undoToken: 'old' })])
    await undoAttachmentDelete(popUndo(), queryClient)
    mockFetch.mockClear()

    await redoAttachmentDelete(popRedo(), queryClient)

    expect(requests()).toEqual([
      ['DELETE', '/api/projects/PUNT/tickets/t1/attachments/a', undefined],
    ])
    const { undoStack, redoStack } = stacks()
    expect(redoStack).toHaveLength(0)
    expect(attachmentsOf(undoStack[0]).map((a) => [a.attachment.id, a.undoToken])).toEqual([
      ['a', 'token-1-a'],
    ])
  })

  it('keeps the redo for an attachment the server could not be asked to remove', async () => {
    mockFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    useUndoStore.setState({
      redoStack: [
        {
          action: { type: 'attachmentDelete', attachments: [item('a')] },
          timestamp: 1,
          projectId: PROJECT,
        },
      ],
    })

    await redoAttachmentDelete(popRedo(), queryClient)

    const { undoStack, redoStack } = stacks()
    expect(undoStack).toHaveLength(0)
    expect(attachmentsOf(redoStack[0]).map((a) => a.attachment.id)).toEqual(['a'])
  })
})

describe('undoAttachmentAdd and redoAttachmentAdd', () => {
  const added = () => {
    useUndoStore.getState().pushAttachmentAdd(PROJECT, [item('a'), item('b')])
    return popUndo()
  }

  it('undo removes the attachments and keeps the tokens for redo', async () => {
    await undoAttachmentAdd(added(), queryClient)

    expect(requests().map(([method, url]) => [method, url])).toEqual([
      ['DELETE', '/api/projects/PUNT/tickets/t1/attachments/a'],
      ['DELETE', '/api/projects/PUNT/tickets/t1/attachments/b'],
    ])
    const { undoStack, redoStack } = stacks()
    expect(undoStack).toHaveLength(0)
    expect(redoStack[0].action.type).toBe('attachmentAdd')
    expect(attachmentsOf(redoStack[0]).map((a) => a.undoToken)).toEqual(['token-1-a', 'token-2-b'])
  })

  it('redo puts the same attachments back from the tokens: it does not attach the files anew', async () => {
    await undoAttachmentAdd(added(), queryClient)
    mockFetch.mockClear()

    await redoAttachmentAdd(popRedo(), queryClient)

    expect(requests()).toEqual([
      [
        'POST',
        '/api/projects/PUNT/tickets/t1/attachments/restore',
        { undoTokens: ['token-1-a', 'token-2-b'] },
      ],
    ])
    const { undoStack, redoStack } = stacks()
    expect(redoStack).toHaveLength(0)
    expect(undoStack[0].action.type).toBe('attachmentAdd')
    // The same attachments, under the ids they had
    expect(attachmentsOf(undoStack[0]).map((a) => a.attachment.id)).toEqual(['a', 'b'])
  })

  it('treats an attachment that is already gone as removed, with nothing to bring it back', async () => {
    server({ refuse: { '/attachments/a': [404, 'Attachment not found'] } })

    await undoAttachmentAdd(added(), queryClient)

    expect(attachmentsOf(stacks().redoStack[0]).map((a) => [a.attachment.id, a.undoToken])).toEqual(
      [
        ['a', null],
        ['b', 'token-1-b'],
      ],
    )
    expect(showToast.error).not.toHaveBeenCalled()
  })

  it('keeps the undo when the server refuses to remove', async () => {
    server({ refuse: { '/attachments/': [500, 'Internal server error'] } })
    const entry = added()

    await undoAttachmentAdd(entry, queryClient)

    const { undoStack, redoStack } = stacks()
    expect(redoStack).toHaveLength(0)
    expect(attachmentsOf(undoStack[0]).map((a) => a.attachment.id)).toEqual(['a', 'b'])
    expect(showToast.error).toHaveBeenCalledWith('Failed to undo attachment add', {
      description: 'Internal server error. Press Ctrl+Z to try again.',
    })
  })
})

describe('in demo mode', () => {
  it('makes no request: there is no server, and the steps still move between the stacks', async () => {
    vi.mocked(isDemoMode).mockReturnValue(true)

    await deleteAttachments(PROJECT, [item('a')], queryClient)
    await undoAttachmentDelete(popUndo(), queryClient)
    await redoAttachmentDelete(popRedo(), queryClient)

    expect(mockFetch).not.toHaveBeenCalled()
    expect(stacks().undoStack).toHaveLength(1)
  })
})
