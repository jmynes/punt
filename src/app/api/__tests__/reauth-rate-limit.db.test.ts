/**
 * Integration tests for the limit on password and code guesses at the routes
 * that ask for the password again (real test database and real limiter; only
 * the session is mocked).
 *
 * Whoever holds a session could otherwise try passwords without end. Every
 * such route takes its guesses from one budget per user: five failures in
 * fifteen minutes, whichever routes they are spread over and whatever the
 * request headers say. A confirmation that succeeds costs nothing.
 */

import bcrypt from 'bcryptjs'
import { generateSync } from 'otplib'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const USER_ID = 'punt456-rl-user'
const OTHER_USER_ID = 'punt456-rl-other'
const TOTP_USER_ID = 'punt456-rl-totp'
const TARGET_USERNAME = 'punt456-rl-target'
const PASSWORD = 'Correct-Horse-456'
const WRONG_PASSWORD = 'not-the-password'
const EMAIL = 'punt456-rl-user@example.test'
const FAILURE_LIMIT = 5
const BCRYPT_TEST_ROUNDS = 4

const session = vi.hoisted(() => ({ userId: 'punt456-rl-user' }))

// The upload of Claude CLI credentials is refused before the password is asked
// for, unless a system admin has switched that provider on
vi.mock('@/lib/system-settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/system-settings')>()),
  isClaudeCliChatEnabled: async () => true,
}))

vi.mock('@/lib/auth-helpers', () => {
  const user = () => ({
    id: session.userId,
    username: session.userId,
    isSystemAdmin: true,
    isActive: true,
  })
  return {
    requireAuth: vi.fn(async () => user()),
    requireSystemAdmin: vi.fn(async () => user()),
    requireMembership: vi.fn(async () => undefined),
    requirePermission: vi.fn(async () => undefined),
    // DELETE /api/projects/[projectId] re-authenticates, then finds no such project
    requireProjectByKey: vi.fn(async () => 'punt456-no-such-project'),
    getSessionBinding: vi.fn(async () => null),
  }
})

import { POST as EXPORT_DATABASE } from '@/app/api/admin/database/export/route'
import { POST as IMPORT_DATABASE } from '@/app/api/admin/database/import/route'
import { POST as WIPE_DATABASE } from '@/app/api/admin/database/wipe/route'
import { POST as WIPE_PROJECTS } from '@/app/api/admin/database/wipe-projects/route'
import { DELETE as RESET_USER_2FA } from '@/app/api/admin/users/[username]/2fa/route'
import { DELETE as DELETE_USER, PATCH as UPDATE_USER } from '@/app/api/admin/users/[username]/route'
import { POST as CREATE_USER } from '@/app/api/admin/users/route'
import { POST as VERIFY_CREDENTIALS } from '@/app/api/auth/verify-credentials/route'
import {
  DELETE as DELETE_ANTHROPIC_KEY,
  POST as STORE_ANTHROPIC_KEY,
} from '@/app/api/me/anthropic-key/route'
import {
  DELETE as DELETE_CLAUDE_SESSION,
  POST as STORE_CLAUDE_SESSION,
} from '@/app/api/me/claude-session/route'
import { PATCH as CHANGE_EMAIL } from '@/app/api/me/email/route'
import { POST as CREATE_MCP_KEY, DELETE as DELETE_MCP_KEY } from '@/app/api/me/mcp-key/route'
import { PATCH as CHANGE_PASSWORD } from '@/app/api/me/password/route'
import { DELETE as DELETE_PROJECT } from '@/app/api/projects/[projectId]/route'
import { db } from '@/lib/db'
import { RATE_LIMITS } from '@/lib/rate-limit'
import { encryptTotpSecret, generateTotpSecret } from '@/lib/totp'

// Every counted request is a committed write, and the database host may be busy.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

type SecondFactor = { totpCode?: string; isRecoveryCode?: boolean }

interface ReauthRoute {
  name: string
  /**
   * Send a request whose confirmation is `password` (and `factor`), from a
   * client with the given User-Agent. With the right password the request
   * stops at something harmless after the confirmation.
   */
  send: (password: string, client: string, factor?: SecondFactor) => Promise<Response>
}

function request(method: string, body: unknown, client: string) {
  return new Request('http://localhost:3000/api', {
    method,
    headers: { 'Content-Type': 'application/json', 'User-Agent': client },
    body: JSON.stringify(body),
  })
}

const username = (name: string) => ({ params: Promise.resolve({ username: name }) })

const ROUTES: ReauthRoute[] = [
  {
    name: 'PATCH /api/me/password',
    send: (password, client, factor) =>
      CHANGE_PASSWORD(
        request('PATCH', { currentPassword: password, newPassword: PASSWORD, ...factor }, client),
      ),
  },
  {
    name: 'PATCH /api/me/email',
    send: (password, client, factor) =>
      CHANGE_EMAIL(request('PATCH', { email: EMAIL, password, ...factor }, client)),
  },
  {
    name: 'POST /api/me/mcp-key',
    send: (password, client, factor) =>
      CREATE_MCP_KEY(request('POST', { password, ...factor }, client)),
  },
  {
    name: 'DELETE /api/me/mcp-key',
    send: (password, client, factor) =>
      DELETE_MCP_KEY(request('DELETE', { password, ...factor }, client)),
  },
  {
    name: 'POST /api/me/anthropic-key',
    send: (password, client, factor) =>
      STORE_ANTHROPIC_KEY(
        request('POST', { apiKey: 'sk-ant-punt456-test', password, ...factor }, client),
      ),
  },
  {
    name: 'DELETE /api/me/anthropic-key',
    send: (password, client, factor) =>
      DELETE_ANTHROPIC_KEY(request('DELETE', { password, ...factor }, client)),
  },
  {
    name: 'POST /api/me/claude-session',
    send: (password, client, factor) =>
      STORE_CLAUDE_SESSION(
        request('POST', { credentials: 'not json', password, ...factor }, client),
      ),
  },
  {
    name: 'DELETE /api/me/claude-session',
    send: (password, client, factor) =>
      DELETE_CLAUDE_SESSION(request('DELETE', { password, ...factor }, client)),
  },
  {
    name: 'POST /api/admin/database/export',
    // Stops at "an encryption password is required": an account has two-factor
    send: (password, client, factor) =>
      EXPORT_DATABASE(request('POST', { confirmPassword: password, ...factor }, client)),
  },
  {
    name: 'POST /api/admin/database/import',
    send: (password, client, factor) =>
      IMPORT_DATABASE(
        request(
          'POST',
          {
            content: Buffer.from('not a backup').toString('base64'),
            confirmPassword: password,
            confirmText: 'REPLACE ALL DATA',
            ...factor,
          },
          client,
        ),
      ),
  },
  {
    name: 'POST /api/admin/database/wipe',
    send: (password, client, factor) =>
      WIPE_DATABASE(
        request(
          'POST',
          {
            currentPassword: password,
            username: 'punt456-new-admin',
            password: 'Unused-Password-456',
            confirmText: 'not the confirmation text',
            ...factor,
          },
          client,
        ),
      ),
  },
  {
    name: 'POST /api/admin/database/wipe-projects',
    send: (password, client, factor) =>
      WIPE_PROJECTS(
        request(
          'POST',
          { confirmPassword: password, confirmText: 'not the confirmation text', ...factor },
          client,
        ),
      ),
  },
  {
    name: 'DELETE /api/projects/[projectId]',
    send: (password, client, factor) =>
      DELETE_PROJECT(request('DELETE', { confirmPassword: password, ...factor }, client), {
        params: Promise.resolve({ projectId: 'PUNT456' }),
      }),
  },
  {
    name: 'POST /api/admin/users',
    // Stops at "the new user's password is too weak"
    send: (password, client, factor) =>
      CREATE_USER(
        request(
          'POST',
          {
            username: 'punt456-rl-never',
            name: 'Never Created',
            password: 'weak',
            confirmPassword: password,
            ...factor,
          },
          client,
        ),
      ),
  },
  {
    name: 'PATCH /api/admin/users/[username]',
    // Stops at validation: isActive is not a boolean
    send: (password, client, factor) =>
      UPDATE_USER(
        request('PATCH', { isActive: 'yes', confirmPassword: password, ...factor }, client),
        username(TARGET_USERNAME),
      ),
  },
  {
    name: 'PATCH /api/admin/users/[username] (password reset)',
    // Stops at "the new password is too weak"
    send: (password, client, factor) =>
      UPDATE_USER(
        request('PATCH', { password: 'weak', confirmPassword: password, ...factor }, client),
        username(TARGET_USERNAME),
      ),
  },
  {
    name: 'DELETE /api/admin/users/[username]',
    // Stops at "no such user"
    send: (password, client, factor) =>
      DELETE_USER(
        request('DELETE', { confirmPassword: password, ...factor }, client),
        username('punt456-rl-nobody'),
      ),
  },
  {
    name: 'DELETE /api/admin/users/[username]/2fa',
    // Stops at "no such user"
    send: (password, client, factor) =>
      RESET_USER_2FA(
        request('DELETE', { password, ...factor }, client),
        username('punt456-rl-nobody'),
      ),
  },
  {
    name: 'POST /api/auth/verify-credentials',
    send: (password, client) => VERIFY_CREDENTIALS(request('POST', { password }, client)),
  },
]

function routeNamed(name: string): ReauthRoute {
  const found = ROUTES.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`No such route in this test: ${name}`)
  return found
}

let totpSecret: string

async function removeTestData() {
  await db.agent.deleteMany({ where: { ownerId: { startsWith: 'punt456-rl-' } } })
  await db.user.deleteMany({ where: { id: { startsWith: 'punt456-rl-' } } })
}

/** The failures counted against a user, across every re-authenticated route. */
async function countedFailures(userId: string) {
  const row = await db.rateLimit.findUnique({
    where: { identifier_endpoint: { identifier: userId, endpoint: 'auth/reauth' } },
  })
  return row?.count ?? 0
}

async function statuses(count: number, send: (i: number) => Promise<Response>) {
  const result: number[] = []
  for (let i = 0; i < count; i++) {
    result.push((await send(i)).status)
  }
  return result
}

beforeAll(async () => {
  vi.stubEnv('AUTH_SECRET', 'test-auth-secret-value')
  await removeTestData()
  const passwordHash = await bcrypt.hash(PASSWORD, BCRYPT_TEST_ROUNDS)
  totpSecret = generateTotpSecret()
  await db.user.createMany({
    data: [
      { id: USER_ID, username: USER_ID, name: 'User', email: EMAIL, passwordHash },
      { id: OTHER_USER_ID, username: OTHER_USER_ID, name: 'Other', passwordHash },
      {
        id: TOTP_USER_ID,
        username: TOTP_USER_ID,
        name: 'Totp',
        passwordHash,
        totpEnabled: true,
        totpSecret: encryptTotpSecret(totpSecret),
      },
      { id: 'punt456-rl-target-id', username: TARGET_USERNAME, name: 'Target', passwordHash },
    ],
  })
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await removeTestData()
  await db.rateLimit.deleteMany()
})

beforeEach(async () => {
  // This file owns the test database while it runs (database tests run one file at a time).
  await db.rateLimit.deleteMany()
  await db.user.update({ where: { id: TOTP_USER_ID }, data: { totpLastUsedAt: null } })
  session.userId = USER_ID
})

afterEach(() => {
  vi.useRealTimers()
})

describe('the limit itself', () => {
  it('is five failed confirmations per fifteen minutes', () => {
    expect((RATE_LIMITS as Record<string, unknown>)['auth/reauth']).toEqual({
      limit: FAILURE_LIMIT,
      windowMs: 15 * 60 * 1000,
    })
  })
})

describe.each(ROUTES)('$name', (route) => {
  it('stops checking passwords after five wrong ones, whatever headers the requests carry', async () => {
    const result = await statuses(FAILURE_LIMIT + 2, (i) =>
      route.send(WRONG_PASSWORD, `browser-${i}`),
    )

    expect(result).toEqual([...Array(FAILURE_LIMIT).fill(401), 429, 429])
    expect(await countedFailures(USER_ID)).toBe(FAILURE_LIMIT)
  })

  it('refuses the right password too while the user is locked out', async () => {
    await statuses(FAILURE_LIMIT, (i) => route.send(WRONG_PASSWORD, `browser-${i}`))

    const response = await route.send(PASSWORD, 'browser-right')

    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toMatch(/^\d+$/)
    expect(response.headers.get('X-RateLimit-Remaining')).toBe('0')
  })

  it('does not count a confirmation that succeeds', async () => {
    await statuses(2, () => route.send(WRONG_PASSWORD, 'browser'))

    const response = await route.send(PASSWORD, 'browser')

    expect([401, 429]).not.toContain(response.status)
    expect(await countedFailures(USER_ID)).toBe(2)
  })

  it('does not let one user use up the budget of another with the same headers', async () => {
    await statuses(FAILURE_LIMIT + 1, () => route.send(WRONG_PASSWORD, 'shared-browser'))

    session.userId = OTHER_USER_ID
    const response = await route.send(WRONG_PASSWORD, 'shared-browser')

    expect(response.status).toBe(401)
    expect(await countedFailures(OTHER_USER_ID)).toBe(1)
  })
})

describe('one budget for all of them', () => {
  it('counts wrong passwords at different routes together', async () => {
    const result = [
      ...(await statuses(2, () =>
        routeNamed('POST /api/me/mcp-key').send(WRONG_PASSWORD, 'browser'),
      )),
      ...(await statuses(2, () =>
        routeNamed('DELETE /api/projects/[projectId]').send(WRONG_PASSWORD, 'browser'),
      )),
      (await routeNamed('PATCH /api/admin/users/[username]').send(WRONG_PASSWORD, 'browser'))
        .status,
      (await routeNamed('DELETE /api/admin/users/[username]').send(WRONG_PASSWORD, 'browser'))
        .status,
      (await routeNamed('POST /api/auth/verify-credentials').send(WRONG_PASSWORD, 'browser'))
        .status,
    ]

    expect(result).toEqual([401, 401, 401, 401, 401, 429, 429])
  })

  it('lets only five of twenty simultaneous wrong passwords be checked', async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        routeNamed('DELETE /api/me/mcp-key').send(WRONG_PASSWORD, 'browser'),
      ),
    )

    const result = responses.map((response) => response.status)
    expect(result.filter((status) => status === 401)).toHaveLength(FAILURE_LIMIT)
    expect(result.filter((status) => status === 429)).toHaveLength(20 - FAILURE_LIMIT)
  })
})

describe('the second factor', () => {
  // DELETE /api/me/mcp-key: nothing to delete, so every confirmed request answers 200
  const mcpKey = routeNamed('DELETE /api/me/mcp-key')

  beforeEach(() => {
    session.userId = TOTP_USER_ID
  })

  it('counts wrong codes like wrong passwords', async () => {
    const result = await statuses(FAILURE_LIMIT + 2, () =>
      mcpKey.send(PASSWORD, 'browser', { totpCode: '000000' }),
    )

    expect(result).toEqual([...Array(FAILURE_LIMIT).fill(401), 429, 429])
  })

  it('does not count a request that has the right password and no code yet', async () => {
    const result = await statuses(FAILURE_LIMIT + 3, () => mcpKey.send(PASSWORD, 'browser'))

    expect(result).toEqual(Array(FAILURE_LIMIT + 3).fill(401))
    expect(await countedFailures(TOTP_USER_ID)).toBe(0)
  })

  it('does not count a right code that was already used', async () => {
    // Mark as used every step whose code the verifier can accept while this
    // test runs: up to the one after next, in case the clock crosses a boundary.
    const currentStep = Math.floor(Date.now() / 30_000) * 30_000
    await db.user.update({
      where: { id: TOTP_USER_ID },
      data: { totpLastUsedAt: new Date(currentStep + 60_000) },
    })

    const result = await statuses(FAILURE_LIMIT + 3, () =>
      mcpKey.send(PASSWORD, 'browser', { totpCode: generateSync({ secret: totpSecret }) }),
    )

    expect(result).toEqual(Array(FAILURE_LIMIT + 3).fill(401))
    expect(await countedFailures(TOTP_USER_ID)).toBe(0)
  })

  it('does not count a right code', async () => {
    const response = await mcpKey.send(PASSWORD, 'browser', {
      totpCode: generateSync({ secret: totpSecret }),
    })

    expect(response.status).toBe(200)
    expect(await countedFailures(TOTP_USER_ID)).toBe(0)
  })
})
