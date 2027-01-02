/**
 * An answer that failed or is incomplete (real test database; the session and
 * the model provider are mocked): the conversation keeps the reason, apart
 * from the text that goes back to the model, and an unexpected error is not
 * shown in its own words.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamEvent } from '@/lib/chat/providers'
import { db } from '@/lib/db'

const USER = { id: 'chatfail-user', username: 'chatfail-user', name: 'User', isSystemAdmin: false }

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/auth-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-helpers')>()),
  requireAuth: vi.fn(async () => ({ ...USER, email: null, avatar: null, isActive: true })),
}))

const provider = vi.hoisted(() => ({
  answer: (_onEvent: (event: StreamEvent) => void): void => {},
}))
vi.mock('@/lib/chat/providers', () => ({
  getUserProvider: vi.fn(async () => ({
    name: 'Test provider',
    isConfigured: async () => true,
    sendMessage: async (params: { onEvent: (event: StreamEvent) => void }) =>
      provider.answer(params.onEvent),
  })),
}))

import { POST } from '../route'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const cleanup = () => db.user.deleteMany({ where: { id: USER.id } })

async function chat() {
  const response = await POST(
    new Request('http://localhost/api/chat', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Hello' }] }),
    }),
  )
  const stream = await response.text()
  const stored = await db.chatMessage.findFirst({
    where: { role: 'assistant', session: { userId: USER.id } },
  })
  return { stream, stored }
}

beforeEach(async () => {
  await cleanup()
  await db.user.create({ data: { ...USER, passwordHash: 'x' } })
})
afterAll(cleanup)

describe('POST /api/chat: failures', () => {
  it('stores what there is of the answer, and the reason next to it', async () => {
    provider.answer = (onEvent) => {
      onEvent({ type: 'text', content: 'Half an' })
      onEvent({ type: 'error', error: 'The answer was cut off' })
    }
    const { stream, stored } = await chat()
    expect(stream).toContain('The answer was cut off')
    expect(stored).toMatchObject({
      content: 'Half an',
      metadata: { error: 'The answer was cut off' },
    })
  })

  it('stores the reason when there is no answer at all', async () => {
    provider.answer = (onEvent) => onEvent({ type: 'error', error: 'Declined' })
    expect((await chat()).stored).toMatchObject({ content: '', metadata: { error: 'Declined' } })
  })

  it('does not show an unexpected error in its own words', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    provider.answer = () => {
      throw new Error('connect ECONNREFUSED 10.0.0.5:5432')
    }
    const { stream } = await chat()
    expect(stream).toContain('Something went wrong')
    expect(stream).not.toContain('ECONNREFUSED')
    log.mockRestore()
  })
})
