/**
 * The chat credentials of a user (real test database; only the sign-in and the
 * password confirmation are mocked): the Claude CLI provider is refused at
 * every entry point until a system admin switches it on, and the Anthropic API
 * key is stored encrypted, converted from plain text and carried by a backup.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { encryptStoredAnthropicKeys, readAnthropicKey } from '@/lib/chat/anthropic-key'
import { encryptSession } from '@/lib/chat/encryption'
import { exportDatabase } from '@/lib/database-export'
import { importDatabase } from '@/lib/database-import'
import { db } from '@/lib/db'

const USER = { id: 'chatprov-user', username: 'chatprov-user', name: 'User', isSystemAdmin: true }
const KEY = 'sk-ant-test-0123456789'

const signedIn = async () => ({ ...USER, email: null, avatar: null, isActive: true })
vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/auth-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-helpers')>()),
  requireAuth: vi.fn(() => signedIn()),
  requireSystemAdmin: vi.fn(() => signedIn()),
}))
vi.mock('@/lib/reauth', () => ({ requireReauth: vi.fn(async () => null) }))
const runClaudeCli = vi.hoisted(() => vi.fn(async () => null))
vi.mock('@/lib/chat/providers/claude-cli-process', () => ({ runClaudeCli }))

import { PATCH as patchSettings } from '@/app/api/admin/settings/route'
import { POST as chat } from '@/app/api/chat/route'
import * as anthropicKey from '../anthropic-key/route'
import * as claudeSession from '../claude-session/route'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const request = (body: unknown, method = 'POST') =>
  new Request('http://localhost/api', { method, body: JSON.stringify(body) })
const say = () => chat(request({ messages: [{ role: 'user', content: 'Hello' }] }))
const upload = () =>
  claudeSession.POST(
    request({ credentials: '{"claudeAiOauth":{"accessToken":"token"}}', password: 'x' }),
  )
const patch = (body: unknown) => claudeSession.PATCH(request(body, 'PATCH'))
const switchCli = (claudeCliChatEnabled: boolean) =>
  patchSettings(request({ claudeCliChatEnabled }, 'PATCH'))
const user = () => db.user.findUniqueOrThrow({ where: { id: USER.id } })
const setUser = (data: Parameters<typeof db.user.update>[0]['data']) =>
  db.user.update({ where: { id: USER.id }, data })

async function cleanup() {
  await db.user.deleteMany({ where: { id: USER.id } })
  await db.systemSettings.deleteMany()
}
beforeEach(async () => {
  await cleanup()
  runClaudeCli.mockClear()
  await db.user.create({ data: { ...USER, passwordHash: 'x' } })
})
afterAll(cleanup)

describe('the Claude CLI provider', () => {
  const chosen = () =>
    setUser({
      chatProvider: 'claude-cli',
      claudeSessionEncrypted: encryptSession('{"accessToken":"t"}'),
    })

  it('is off on a new server, and refused everywhere', async () => {
    await chosen()
    expect(await (await claudeSession.GET()).json()).toMatchObject({ cliEnabled: false })

    for (const answer of [
      await say(),
      await upload(),
      await patch({ provider: 'claude-cli' }),
      await patch({ enabledMcpServers: [] }),
    ]) {
      expect(answer.status).toBe(403)
      expect((await answer.json()).error).toContain('switched off on this server')
    }
    expect(runClaudeCli).not.toHaveBeenCalled()
  })

  it('can still be left, and its stored session removed, while it is off', async () => {
    await chosen()
    expect((await patch({ provider: 'anthropic' })).status).toBe(200)
    expect((await claudeSession.DELETE(request({ password: 'x' }, 'DELETE'))).status).toBe(200)
    expect(await user()).toMatchObject({ chatProvider: 'anthropic', claudeSessionEncrypted: null })
  })

  it('works once an admin switches it on, and is refused again when switched off', async () => {
    expect((await switchCli(true)).status).toBe(200)
    expect((await upload()).status).toBe(200)
    expect((await user()).chatProvider).toBe('claude-cli')
    const answer = await say()
    expect(answer.status).toBe(200)
    await answer.text()
    expect(runClaudeCli).toHaveBeenCalledTimes(1)

    await switchCli(false)
    expect((await say()).status).toBe(403)
    expect(runClaudeCli).toHaveBeenCalledTimes(1)
  })

  it('is as the backup says after an import, and off when the backup does not say', async () => {
    await switchCli(true)
    const data = await exportDatabase()
    await switchCli(false)
    await importDatabase(data)
    expect((await db.systemSettings.findFirstOrThrow()).claudeCliChatEnabled).toBe(true)

    delete data.systemSettings?.claudeCliChatEnabled
    await importDatabase(data)
    expect((await db.systemSettings.findFirstOrThrow()).claudeCliChatEnabled).toBe(false)
  })
})

describe('the Anthropic API key', () => {
  const status = async () => (await anthropicKey.GET()).json()

  it('is stored encrypted', async () => {
    const answer = await anthropicKey.POST(request({ apiKey: KEY, password: 'x' }))
    expect(answer.status).toBe(200)
    const { anthropicApiKey } = await user()
    expect(anthropicApiKey).not.toContain('sk-ant')
    expect(readAnthropicKey(anthropicApiKey)).toBe(KEY)
    expect(await status()).toEqual({ hasKey: true, keyHint: '6789' })
  })

  it('works when stored in plain text, and is converted once', async () => {
    await setUser({ anthropicApiKey: KEY })
    expect(await status()).toEqual({ hasKey: true, keyHint: '6789' })

    expect(await encryptStoredAnthropicKeys(db)).toBe(1)
    const { anthropicApiKey } = await user()
    expect(anthropicApiKey).not.toContain('sk-ant')
    expect(await status()).toEqual({ hasKey: true, keyHint: '6789' })

    expect(await encryptStoredAnthropicKeys(db)).toBe(0)
    expect((await user()).anthropicApiKey).toBe(anthropicApiKey)
  })

  it('is asked for again when this server cannot read it', async () => {
    await setUser({ anthropicApiKey: 'bm90IG91cnM=' })
    expect(await status()).toEqual({ hasKey: false, keyHint: null })
  })

  it('comes encrypted out of a backup that holds it in plain text', async () => {
    await setUser({ anthropicApiKey: KEY })
    const data = await exportDatabase()
    expect((await importDatabase(data)).success).toBe(true)
    const { anthropicApiKey } = await user()
    expect(anthropicApiKey).not.toContain('sk-ant')
    expect(readAnthropicKey(anthropicApiKey)).toBe(KEY)
  })
})
