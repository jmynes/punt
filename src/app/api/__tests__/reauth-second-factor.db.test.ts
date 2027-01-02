/**
 * Integration tests for the second factor on re-authenticated actions (real
 * test database; only the session is mocked).
 *
 * Every route that asks for the password again before a sensitive action also
 * asks a user with two-factor authentication for a code. Each of them must
 * accept one code for one request only: an authenticator code or a recovery
 * code that has authorised a request, or a sign-in, authorises nothing else.
 *
 * Each request below carries the correct password and then stops, after
 * re-authentication, at something harmless (a validation error, a missing
 * project) wherever the route allows it. `passed` is the status that shows the
 * request got past re-authentication.
 */

import bcrypt from 'bcryptjs'
import { generateSync } from 'otplib'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const USER_ID = 'punt452-reauth-user'
const USERNAME = 'punt452-reauth-user'
const EMAIL = 'punt452-reauth@example.test'
const PASSWORD = 'Correct-Horse-452'
const RECOVERY_CODES = ['AAAAA-00001', 'BBBBB-00002', 'CCCCC-00003', 'DDDDD-00004']
// The app hashes with 12 rounds; 4 keeps these tests fast and verifies the same way.
const BCRYPT_TEST_ROUNDS = 4

// The upload of Claude CLI credentials is refused before the password is asked
// for, unless a system admin has switched that provider on
vi.mock('@/lib/system-settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/system-settings')>()),
  isClaudeCliChatEnabled: async () => true,
}))

vi.mock('@/lib/auth-helpers', () => {
  const user = {
    id: 'punt452-reauth-user',
    username: 'punt452-reauth-user',
    isSystemAdmin: true,
    isActive: true,
  }
  return {
    requireAuth: vi.fn(async () => user),
    requireSystemAdmin: vi.fn(async () => user),
    requireMembership: vi.fn(async () => undefined),
    requirePermission: vi.fn(async () => undefined),
    // DELETE /api/projects/[projectId] re-authenticates, then finds no such project
    requireProjectByKey: vi.fn(async () => 'punt452-no-such-project'),
  }
})

// Lets a test hold every recovery-code check until all the concurrent requests
// have read the stored codes, so each one decides against the same snapshot.
const recoveryCheck = vi.hoisted(() => ({
  afterVerify: null as (() => Promise<void>) | null,
}))

vi.mock('@/lib/totp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/totp')>()
  return {
    ...actual,
    verifyRecoveryCode: async (code: string, hashedCodes: unknown) => {
      const index = await actual.verifyRecoveryCode(code, hashedCodes)
      await recoveryCheck.afterVerify?.()
      return index
    },
  }
})

// Lets a test hold every request at the point where it presents its code,
// until all the concurrent requests have got that far. By then each of them
// has made the route's own checks against the account as it was, so they all
// compete for the code, and none is answered by what the winner did afterwards
// (a request that arrives once two-factor is switched off is rightly told so,
// with a 400, and would say nothing about the code).
const secondFactorCheck = vi.hoisted(() => ({
  beforeConsume: null as (() => Promise<void>) | null,
}))

vi.mock('@/lib/second-factor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/second-factor')>()
  return {
    ...actual,
    verifyAndConsumeSecondFactor: async (
      ...args: Parameters<typeof actual.verifyAndConsumeSecondFactor>
    ) => {
      await secondFactorCheck.beforeConsume?.()
      return actual.verifyAndConsumeSecondFactor(...args)
    },
  }
})

import { POST as EXPORT_DATABASE } from '@/app/api/admin/database/export/route'
import { POST as IMPORT_DATABASE } from '@/app/api/admin/database/import/route'
import { POST as WIPE_DATABASE } from '@/app/api/admin/database/wipe/route'
import { POST as WIPE_PROJECTS } from '@/app/api/admin/database/wipe-projects/route'
import { DELETE as RESET_USER_2FA } from '@/app/api/admin/users/[username]/2fa/route'
import { DELETE as DELETE_USER, PATCH as UPDATE_USER } from '@/app/api/admin/users/[username]/route'
import { POST as CREATE_USER } from '@/app/api/admin/users/route'
import { POST as DISABLE_2FA } from '@/app/api/me/2fa/disable/route'
import { POST as REGENERATE_CODES } from '@/app/api/me/2fa/recovery-codes/regenerate/route'
import { DELETE as DELETE_ACCOUNT } from '@/app/api/me/account/route'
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
import { countRemainingRecoveryCodes, encryptTotpSecret, generateTotpSecret } from '@/lib/totp'

// Each test makes a few dozen round trips to a database that other test runs may share.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

type SecondFactor = { totpCode?: string; isRecoveryCode?: boolean }

interface ReauthRoute {
  name: string
  /** The status of a request that got past re-authentication. */
  passed: number
  send: (factor: SecondFactor) => Promise<Response>
  /**
   * These routes also take a code without being told which kind it is: one
   * shaped like a recovery code is taken for one.
   */
  detectsCodeKind?: boolean
  /** Whether the account still has its two-factor settings after a request that passed. */
  keepsTwoFactor?: boolean
}

function request(method: string, body: unknown) {
  return new Request('http://localhost:3000/api', {
    method,
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'punt452-reauth-client' },
    body: JSON.stringify(body),
  })
}

const ROUTES: ReauthRoute[] = [
  {
    name: 'PATCH /api/me/password',
    passed: 400, // the new password is the current one
    send: (factor) =>
      CHANGE_PASSWORD(
        request('PATCH', { currentPassword: PASSWORD, newPassword: PASSWORD, ...factor }),
      ),
  },
  {
    name: 'PATCH /api/me/email',
    passed: 400, // the new address is the current one
    send: (factor) =>
      CHANGE_EMAIL(request('PATCH', { email: EMAIL, password: PASSWORD, ...factor })),
  },
  {
    name: 'DELETE /api/me/account',
    passed: 200,
    keepsTwoFactor: false,
    send: (factor) =>
      DELETE_ACCOUNT(
        request('DELETE', { password: PASSWORD, confirmation: 'DELETE MY ACCOUNT', ...factor }),
      ),
  },
  {
    name: 'POST /api/me/mcp-key',
    passed: 200,
    send: (factor) => CREATE_MCP_KEY(request('POST', { password: PASSWORD, ...factor })),
  },
  {
    name: 'DELETE /api/me/mcp-key',
    passed: 200,
    send: (factor) => DELETE_MCP_KEY(request('DELETE', { password: PASSWORD, ...factor })),
  },
  {
    name: 'POST /api/me/anthropic-key',
    passed: 200,
    send: (factor) =>
      STORE_ANTHROPIC_KEY(
        request('POST', { apiKey: 'sk-ant-punt452-test', password: PASSWORD, ...factor }),
      ),
  },
  {
    name: 'DELETE /api/me/anthropic-key',
    passed: 200,
    send: (factor) => DELETE_ANTHROPIC_KEY(request('DELETE', { password: PASSWORD, ...factor })),
  },
  {
    name: 'POST /api/me/claude-session',
    passed: 400, // the credentials are not JSON
    send: (factor) =>
      STORE_CLAUDE_SESSION(
        request('POST', { credentials: 'not json', password: PASSWORD, ...factor }),
      ),
  },
  {
    name: 'DELETE /api/me/claude-session',
    passed: 200,
    send: (factor) => DELETE_CLAUDE_SESSION(request('DELETE', { password: PASSWORD, ...factor })),
  },
  {
    name: 'POST /api/me/2fa/disable',
    passed: 200,
    detectsCodeKind: true,
    keepsTwoFactor: false,
    send: (factor) => DISABLE_2FA(request('POST', { password: PASSWORD, ...factor })),
  },
  {
    name: 'POST /api/me/2fa/recovery-codes/regenerate',
    passed: 200,
    detectsCodeKind: true,
    send: (factor) => REGENERATE_CODES(request('POST', { password: PASSWORD, ...factor })),
  },
  {
    name: 'POST /api/admin/database/export',
    passed: 400, // no encryption password although an account has two-factor
    send: (factor) => EXPORT_DATABASE(request('POST', { confirmPassword: PASSWORD, ...factor })),
  },
  {
    name: 'POST /api/admin/database/import',
    passed: 400, // the content is not a backup
    send: (factor) =>
      IMPORT_DATABASE(
        request('POST', {
          content: Buffer.from('not a backup').toString('base64'),
          confirmPassword: PASSWORD,
          confirmText: 'REPLACE ALL DATA',
          ...factor,
        }),
      ),
  },
  {
    name: 'POST /api/admin/database/wipe',
    passed: 400, // the confirmation text is wrong
    send: (factor) =>
      WIPE_DATABASE(
        request('POST', {
          currentPassword: PASSWORD,
          username: 'punt452-new-admin',
          password: 'Unused-Password-452',
          confirmText: 'not the confirmation text',
          ...factor,
        }),
      ),
  },
  {
    name: 'POST /api/admin/database/wipe-projects',
    passed: 400, // the confirmation text is wrong
    send: (factor) =>
      WIPE_PROJECTS(
        request('POST', {
          confirmPassword: PASSWORD,
          confirmText: 'not the confirmation text',
          ...factor,
        }),
      ),
  },
  {
    name: 'DELETE /api/projects/[projectId]',
    passed: 404, // no such project
    send: (factor) =>
      DELETE_PROJECT(request('DELETE', { confirmPassword: PASSWORD, ...factor }), {
        params: Promise.resolve({ projectId: 'PUNT452' }),
      }),
  },
  {
    name: 'POST /api/admin/users',
    passed: 400, // the new user's password is too weak
    send: (factor) =>
      CREATE_USER(
        request('POST', {
          username: 'punt452-never-created',
          name: 'Never Created',
          password: 'weak',
          confirmPassword: PASSWORD,
          ...factor,
        }),
      ),
  },
  {
    name: 'PATCH /api/admin/users/[username]',
    passed: 400, // isActive is not a boolean
    send: (factor) =>
      UPDATE_USER(request('PATCH', { isActive: 'yes', confirmPassword: PASSWORD, ...factor }), {
        params: Promise.resolve({ username: USERNAME }),
      }),
  },
  {
    name: 'PATCH /api/admin/users/[username] (password reset)',
    passed: 400, // the new password is too weak
    send: (factor) =>
      UPDATE_USER(request('PATCH', { password: 'weak', confirmPassword: PASSWORD, ...factor }), {
        params: Promise.resolve({ username: USERNAME }),
      }),
  },
  {
    name: 'DELETE /api/admin/users/[username]',
    passed: 404, // no such user
    send: (factor) =>
      DELETE_USER(request('DELETE', { confirmPassword: PASSWORD, ...factor }), {
        params: Promise.resolve({ username: 'punt452-no-such-user' }),
      }),
  },
  {
    name: 'DELETE /api/admin/users/[username]/2fa',
    passed: 404, // no such user
    send: (factor) =>
      RESET_USER_2FA(request('DELETE', { password: PASSWORD, ...factor }), {
        params: Promise.resolve({ username: 'punt452-no-such-user' }),
      }),
  },
]

let totpSecret: string
let windowStart: number

function currentCode() {
  return generateSync({ secret: totpSecret })
}

function wrongCodeFor(...validCodes: string[]) {
  return ['000000', '000001', '000002', '000003'].find((code) => !validCodes.includes(code)) ?? ''
}

async function storedUser() {
  return db.user.findUnique({ where: { id: USER_ID } })
}

async function remainingRecoveryCodes() {
  const user = await db.user.findUniqueOrThrow({ where: { id: USER_ID } })
  return countRemainingRecoveryCodes(user.totpRecoveryCodes)
}

/** Releases the held recovery-code checks only once `count` requests have all made theirs. */
function holdRecoveryChecksUntil(count: number) {
  let arrived = 0
  let release: () => void = () => {}
  const allArrived = new Promise<void>((resolve) => {
    release = resolve
  })
  recoveryCheck.afterVerify = () => {
    arrived += 1
    if (arrived >= count) release()
    return allArrived
  }
}

/** Releases the requests held at their second-factor check only once `count` have all reached it. */
function holdSecondFactorChecksUntil(count: number) {
  let arrived = 0
  let release: () => void = () => {}
  const allArrived = new Promise<void>((resolve) => {
    release = resolve
  })
  secondFactorCheck.beforeConsume = () => {
    arrived += 1
    if (arrived >= count) release()
    return allArrived
  }
}

async function cleanup() {
  // This file owns the test database while it runs (database tests run one file at a time).
  await db.rateLimit.deleteMany()
  // POST /api/me/mcp-key leaves an agent that refers to the user
  await db.agent.deleteMany({ where: { ownerId: USER_ID } })
  await db.user.deleteMany({ where: { id: USER_ID } })
  // And the records of the accounts a test deleted: the ids are used again
  await db.deletedUser.deleteMany({ where: { id: USER_ID } })
}

beforeEach(async () => {
  vi.stubEnv('AUTH_SECRET', 'test-auth-secret-value')
  await cleanup()

  // Freeze the clock ten seconds into a 30-second TOTP window so that no test
  // straddles a window boundary. Only Date is faked; timers still run.
  windowStart = Math.floor(Date.now() / 30_000) * 30_000
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(windowStart + 10_000)

  totpSecret = generateTotpSecret()
  await db.user.create({
    data: {
      id: USER_ID,
      username: USERNAME,
      name: 'Reauth User',
      email: EMAIL,
      passwordHash: await bcrypt.hash(PASSWORD, BCRYPT_TEST_ROUNDS),
      totpEnabled: true,
      totpSecret: encryptTotpSecret(totpSecret),
      totpRecoveryCodes: await Promise.all(
        RECOVERY_CODES.map((code) => bcrypt.hash(code, BCRYPT_TEST_ROUNDS)),
      ),
    },
  })
})

afterEach(() => {
  recoveryCheck.afterVerify = null
  secondFactorCheck.beforeConsume = null
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

afterAll(async () => {
  await cleanup()
})

describe.each(ROUTES)('$name', (route) => {
  const invalidCode = 'Invalid 2FA code'
  const invalidRecoveryCode = 'Invalid recovery code'
  const keepsTwoFactor = route.keepsTwoFactor ?? true
  // Three, because the tightest limit on these routes is three requests an hour
  const attempts = 3

  it('lets only one of several concurrent requests use the same recovery code', async () => {
    holdRecoveryChecksUntil(attempts)

    const responses = await Promise.all(
      Array.from({ length: attempts }, () =>
        route.send({ totpCode: RECOVERY_CODES[1], isRecoveryCode: true }),
      ),
    )

    const statuses = responses.map((response) => response.status).sort()
    expect(statuses).toEqual([route.passed, ...Array(attempts - 1).fill(401)].sort())
    if (keepsTwoFactor && route.name !== 'POST /api/me/2fa/recovery-codes/regenerate') {
      expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length - 1)
    }
  })

  it('lets only one of several concurrent requests use the same authenticator code', async () => {
    // Without this the requests overlap only by luck: where the winner changes
    // the account (switching two-factor off), a request that got to the route's
    // own checks after that was answered 400 and never presented the code
    holdSecondFactorChecksUntil(attempts)
    const code = currentCode()

    const responses = await Promise.all(
      Array.from({ length: attempts }, () => route.send({ totpCode: code })),
    )

    const statuses = responses.map((response) => response.status).sort()
    expect(statuses).toEqual([route.passed, ...Array(attempts - 1).fill(401)].sort())
  })

  it('accepts an unused authenticator code and remembers its window', async () => {
    const response = await route.send({ totpCode: currentCode() })

    expect(response.status).toBe(route.passed)
    if (keepsTwoFactor) {
      expect((await storedUser())?.totpLastUsedAt).toEqual(new Date(windowStart))
    }
  })

  it('refuses an authenticator code that was already used, for a sign-in or anything else', async () => {
    await db.user.update({
      where: { id: USER_ID },
      data: { totpLastUsedAt: new Date(windowStart) },
    })
    const before = await storedUser()

    const response = await route.send({ totpCode: currentCode() })

    expect(response.status).toBe(401)
    expect((await response.json()).error).toMatch(/already used/)
    expect(await storedUser()).toEqual(before)
  })

  it('refuses a wrong authenticator code', async () => {
    const before = await storedUser()

    const response = await route.send({ totpCode: wrongCodeFor(currentCode()) })

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: invalidCode })
    expect(await storedUser()).toEqual(before)
  })

  it.each(['12345', '1234567', 'abcdef', '12 456'])(
    'refuses a code that is not six digits as an invalid code: "%s"',
    async (code) => {
      const response = await route.send({ totpCode: code })

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: invalidCode })
    },
  )

  it('refuses a wrong recovery code, and a recovery code that was already used', async () => {
    const wrong = await route.send({ totpCode: 'ZZZZZ-99999', isRecoveryCode: true })
    expect(wrong.status).toBe(401)
    expect(await wrong.json()).toEqual({ error: invalidRecoveryCode })
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length)

    if (!keepsTwoFactor || route.name === 'POST /api/me/2fa/recovery-codes/regenerate') return
    expect((await route.send({ totpCode: RECOVERY_CODES[0], isRecoveryCode: true })).status).toBe(
      route.passed,
    )
    const again = await route.send({ totpCode: RECOVERY_CODES[0], isRecoveryCode: true })
    expect(again.status).toBe(401)
    expect(await again.json()).toEqual({ error: invalidRecoveryCode })
    expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length - 1)
  })

  it('leaves the authenticator window alone when a recovery code is used', async () => {
    const response = await route.send({ totpCode: RECOVERY_CODES[2], isRecoveryCode: true })

    expect(response.status).toBe(route.passed)
    if (keepsTwoFactor) {
      expect((await storedUser())?.totpLastUsedAt).toBeNull()
    }
  })

  it('accepts a recovery code however it was typed, as sign-in does', async () => {
    const response = await route.send({
      totpCode: ` ${RECOVERY_CODES[3].toLowerCase()} `,
      isRecoveryCode: true,
    })

    expect(response.status).toBe(route.passed)
    // Where the account keeps its codes: exactly this one was used up
    if (keepsTwoFactor && route.name !== 'POST /api/me/2fa/recovery-codes/regenerate') {
      expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length - 1)
    }
  })

  if (!route.detectsCodeKind) {
    it('still asks for a code when none is sent', async () => {
      const response = await route.send({})

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: '2FA code required', requires2fa: true })
    })

    it('does not take a recovery code for an authenticator code, or the other way round', async () => {
      const asTotp = await route.send({ totpCode: RECOVERY_CODES[0] })
      const asRecovery = await route.send({ totpCode: currentCode(), isRecoveryCode: true })

      expect(asTotp.status).toBe(401)
      expect(asRecovery.status).toBe(401)
      expect(await remainingRecoveryCodes()).toBe(RECOVERY_CODES.length)
      expect((await storedUser())?.totpLastUsedAt).toBeNull()
    })
  }
})
