/**
 * What someone who manages a project's members learns about the other
 * accounts of the installation (real handlers and test database; only the
 * session and the registration mode are stand-ins).
 *
 * - Only a system admin is sent email addresses, and only a system admin can
 *   browse every account.
 * - While anyone can register, a project owner cannot browse at all: adding
 *   someone takes that person's exact username or exact email address, a
 *   wrong guess gets one fixed answer, and guesses are rate limited.
 * - With registration closed, an owner can browse names (no email addresses).
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { PERMISSIONS } from '@/lib/permissions'
import { RATE_LIMITS } from '@/lib/rate-limit'

const caller = vi.hoisted(() => ({ sessionUserId: null as string | null }))
const registration = vi.hoisted(() => ({ open: true }))

vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => (caller.sessionUserId ? { user: { id: caller.sessionUserId } } : null)),
}))
vi.mock('@/lib/registration', () => ({
  isRegistrationOpen: vi.fn(async () => registration.open),
}))

import { GET as getAvailableUsers } from '../../available-users/route'
import { GET as getMember, PATCH as patchMember } from '../[memberId]/route'
import { POST as addMember, GET as getMembers } from '../route'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const PROJECT = { id: 'dir-project', key: 'DIRP' }
const ROLE_OWNER = 'dir-role-owner'
const ROLE_MEMBER = 'dir-role-member'
const ROLE_OTHER = 'dir-role-other'

/** Manages the project's members; not a system admin. */
const OWNER = 'dir-owner'
/** An ordinary member. */
const MEMBER = 'dir-member'
const ADMIN = 'dir-admin'
/** Accounts outside the project. */
const CANDIDATE = 'dir-candidate'
const SECOND = 'dir-second'
const DISABLED = 'dir-disabled'
/** Differs from "dir_wild" in the one character that `_` would match as a wildcard. */
const WILD = 'dirXwild'
const USERS = [OWNER, MEMBER, ADMIN, CANDIDATE, SECOND, DISABLED, WILD]

const emailOf = (id: string) => `${id}.mail@dir.example`
const MEMBER_ROW = 'dir-membership-member'

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT.id } })
  await db.user.deleteMany({ where: { id: { in: USERS } } })
  await db.rateLimit.deleteMany({ where: { endpoint: 'projects/members/add' } })
}

beforeEach(async () => {
  await cleanup()
  registration.open = true
  await db.user.createMany({
    data: USERS.map((id) => ({
      id,
      username: id,
      name: `Person ${id}`,
      email: emailOf(id),
      passwordHash: 'x',
      isSystemAdmin: id === ADMIN,
      isActive: id !== DISABLED,
    })),
  })
  await db.project.create({ data: { id: PROJECT.id, name: 'Directory', key: PROJECT.key } })
  await db.role.createMany({
    data: [
      {
        id: ROLE_OWNER,
        name: 'Owner',
        projectId: PROJECT.id,
        position: 0,
        permissions: Object.values(PERMISSIONS),
      },
      { id: ROLE_MEMBER, name: 'Member', projectId: PROJECT.id, position: 2, permissions: [] },
      { id: ROLE_OTHER, name: 'Other', projectId: PROJECT.id, position: 1, permissions: [] },
    ],
  })
  await db.projectMember.createMany({
    data: [
      { userId: OWNER, projectId: PROJECT.id, roleId: ROLE_OWNER },
      { id: MEMBER_ROW, userId: MEMBER, projectId: PROJECT.id, roleId: ROLE_MEMBER },
    ],
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterAll(cleanup)

const base = 'http://localhost/api/projects/DIRP'
const projectParams = { params: Promise.resolve({ projectId: PROJECT.key }) }
const memberParams = (memberId: string) => ({
  params: Promise.resolve({ projectId: PROJECT.key, memberId }),
})

async function answer(response: Response) {
  return { status: response.status, body: await response.json(), headers: response.headers }
}

async function available(userId: string | null, search = '') {
  caller.sessionUserId = userId
  const query = search ? `?search=${encodeURIComponent(search)}` : ''
  return answer(
    await getAvailableUsers(new Request(`${base}/available-users${query}`), projectParams),
  )
}

async function members(userId: string | null) {
  caller.sessionUserId = userId
  return answer(await getMembers(new Request(`${base}/members`), projectParams))
}

async function add(userId: string | null, body: Record<string, unknown>) {
  caller.sessionUserId = userId
  return answer(
    await addMember(
      new Request(`${base}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roleId: ROLE_MEMBER, ...body }),
      }),
      projectParams,
    ),
  )
}

const isMember = async (userId: string) =>
  (await db.projectMember.count({ where: { userId, projectId: PROJECT.id } })) === 1

/** Every email address anywhere in a response. */
function emailsIn(value: unknown): string[] {
  return JSON.stringify(value).match(/[\w.+-]+@dir\.example/gi) ?? []
}

describe('the list of users who can be added (GET available-users)', () => {
  it('lets a system admin browse every account, with email addresses', async () => {
    const { status, body } = await available(ADMIN)

    expect(status).toBe(200)
    expect(body.mode).toBe('browse')
    const usernames = body.users.map((u: { username: string }) => u.username)
    expect(usernames).toEqual(expect.arrayContaining([CANDIDATE, SECOND, WILD, ADMIN]))
    // Not members, not disabled accounts
    expect(usernames).not.toContain(OWNER)
    expect(usernames).not.toContain(DISABLED)
    expect(body.users.find((u: { id: string }) => u.id === CANDIDATE).email).toBe(
      emailOf(CANDIDATE),
    )
  })

  it('lets a system admin search by a part of an email address', async () => {
    const { body } = await available(ADMIN, 'candidate.mail@')

    expect(body.users.map((u: { id: string }) => u.id)).toEqual([CANDIDATE])
  })

  describe('while anyone can register', () => {
    it('gives a project owner no list at all', async () => {
      const { status, body } = await available(OWNER)

      expect(status).toBe(200)
      expect(body).toEqual({ mode: 'exact', users: [] })
    })

    it.each([
      ['a part of a name', 'Person'],
      ['an exact username', CANDIDATE],
      ['an exact email address', emailOf(CANDIDATE)],
      ['a part of an email address', '@dir.example'],
    ])('gives a project owner nothing for a search by %s', async (_name, search) => {
      const { body } = await available(OWNER, search)

      expect(body).toEqual({ mode: 'exact', users: [] })
    })
  })

  describe('with registration closed', () => {
    beforeEach(() => {
      registration.open = false
    })

    it('lets a project owner browse, without email addresses', async () => {
      const { status, body } = await available(OWNER)

      expect(status).toBe(200)
      expect(body.mode).toBe('browse')
      expect(body.users.map((u: { id: string }) => u.id)).toEqual(
        expect.arrayContaining([CANDIDATE, SECOND, WILD]),
      )
      expect(emailsIn(body)).toEqual([])
      for (const user of body.users) {
        expect(user).not.toHaveProperty('email')
      }
    })

    it('lets a project owner search by name or username', async () => {
      expect((await available(OWNER, 'person dir-cand')).body.users).toHaveLength(1)
      expect((await available(OWNER, 'DIR-SEC')).body.users).toHaveLength(1)
    })

    it.each([
      ['whole', emailOf(CANDIDATE)],
      ['in part', 'candidate.mail'],
      ['by its domain', 'dir.example'],
    ])('does not search email addresses for a project owner (%s)', async (_name, search) => {
      const { body } = await available(OWNER, search)

      // A match would tell the owner that the address belongs to an account
      expect(body.users).toEqual([])
    })
  })

  it('is refused to a member who does not manage members, in either mode', async () => {
    expect((await available(MEMBER)).status).toBe(403)
    registration.open = false
    expect((await available(MEMBER)).status).toBe(403)
  })

  it('is refused without a session', async () => {
    expect((await available(null)).status).toBe(401)
  })
})

describe('the members of a project', () => {
  it.each([
    ['an ordinary member', MEMBER],
    ['the project owner', OWNER],
  ])('are listed for %s without email addresses', async (_name, userId) => {
    const { status, body } = await members(userId)

    expect(status).toBe(200)
    expect(body.map((m: { userId: string }) => m.userId).sort()).toEqual([MEMBER, OWNER].sort())
    expect(body[0].user).toMatchObject({ username: expect.any(String), name: expect.any(String) })
    expect(emailsIn(body)).toEqual([])
  })

  it('are listed for a system admin with email addresses', async () => {
    const { body } = await members(ADMIN)

    expect(emailsIn(body).sort()).toEqual([emailOf(MEMBER), emailOf(OWNER)].sort())
  })

  it('are shown one at a time by the same rule', async () => {
    caller.sessionUserId = OWNER
    const forOwner = await answer(
      await getMember(new Request(`${base}/members/${MEMBER_ROW}`), memberParams(MEMBER_ROW)),
    )
    expect(forOwner.status).toBe(200)
    expect(forOwner.body.user.username).toBe(MEMBER)
    expect(emailsIn(forOwner.body)).toEqual([])

    caller.sessionUserId = ADMIN
    const forAdmin = await answer(
      await getMember(new Request(`${base}/members/${MEMBER_ROW}`), memberParams(MEMBER_ROW)),
    )
    expect(forAdmin.body.user.email).toBe(emailOf(MEMBER))
  })

  it('are returned from a role change by the same rule', async () => {
    const change = (roleId: string) =>
      new Request(`${base}/members/${MEMBER_ROW}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roleId }),
      })

    caller.sessionUserId = OWNER
    const forOwner = await answer(await patchMember(change(ROLE_OTHER), memberParams(MEMBER_ROW)))
    expect(forOwner.status).toBe(200)
    expect(forOwner.body.roleId).toBe(ROLE_OTHER)
    expect(emailsIn(forOwner.body)).toEqual([])

    caller.sessionUserId = ADMIN
    const forAdmin = await answer(await patchMember(change(ROLE_MEMBER), memberParams(MEMBER_ROW)))
    expect(forAdmin.body.user.email).toBe(emailOf(MEMBER))
  })
})

describe('adding a member by exact username or email address (project owner)', () => {
  it.each([
    ['the exact username', CANDIDATE],
    ['the username in another case', CANDIDATE.toUpperCase()],
    ['the exact email address', emailOf(CANDIDATE)],
    ['the email address in another case', emailOf(CANDIDATE).toUpperCase()],
    ['the username with spaces around it', `  ${CANDIDATE} `],
  ])('adds the account with %s', async (_name, identifier) => {
    const { status, body } = await add(OWNER, { identifier })

    expect(status).toBe(200)
    expect(body.userId).toBe(CANDIDATE)
    expect(body.user).toMatchObject({ id: CANDIDATE, username: CANDIDATE })
    expect(await isMember(CANDIDATE)).toBe(true)
    // Not even the address that was typed comes back
    expect(emailsIn(body)).toEqual([])
  })

  it.each([
    ['an identifier that matches nobody', 'dir-nobody'],
    ['the start of a username', CANDIDATE.slice(0, -1)],
    ['a username with something after it', `${CANDIDATE}x`],
    ['the display name', `Person ${CANDIDATE}`],
    ['a part of an email address', emailOf(CANDIDATE).slice(1)],
    ['the domain of an email address', '@dir.example'],
    ['an SQL wildcard for any text', '%'],
    ['an SQL wildcard in an email address', '%@dir.example'],
    ['an SQL wildcard for one character', 'dir_wild'],
    ['the username of a disabled account', DISABLED],
    ['the email address of a disabled account', emailOf(DISABLED)],
    ['the email address of someone who is already a member', emailOf(MEMBER)],
  ])('gives the one fixed answer for %s, and adds nobody', async (_name, identifier) => {
    const membersBefore = await db.projectMember.count({ where: { projectId: PROJECT.id } })
    const nobody = await add(OWNER, { identifier: 'dir-certainly-nobody' })

    const { status, body } = await add(OWNER, { identifier })

    expect(status).toBe(404)
    expect(body).toEqual(nobody.body)
    expect(await db.projectMember.count({ where: { projectId: PROJECT.id } })).toBe(membersBefore)
  })

  it('says so when the username belongs to someone who is already a member', async () => {
    // The owner can see that person in the member list: nothing new is told
    const { status, body } = await add(OWNER, { identifier: MEMBER })

    expect(status).toBe(400)
    expect(body.error).toMatch(/already a member/i)
  })

  it('refuses an unknown role before it looks for anyone', async () => {
    const known = await add(OWNER, { identifier: CANDIDATE, roleId: 'dir-no-such-role' })
    const unknown = await add(OWNER, { identifier: 'dir-nobody', roleId: 'dir-no-such-role' })

    expect(known.status).toBe(400)
    expect(unknown).toMatchObject({ status: 400, body: known.body })
    expect(await isMember(CANDIDATE)).toBe(false)
  })

  it.each([
    ['neither an identifier nor a user id', {}],
    ['both an identifier and a user id', { identifier: CANDIDATE, userId: CANDIDATE }],
    ['an empty identifier', { identifier: '   ' }],
    ['an identifier that is not text', { identifier: { equals: CANDIDATE } }],
  ])('refuses a request with %s', async (_name, body) => {
    expect((await add(OWNER, body)).status).toBe(400)
    expect(await isMember(CANDIDATE)).toBe(false)
  })

  it('is refused to a member who does not manage members', async () => {
    expect((await add(MEMBER, { identifier: CANDIDATE })).status).toBe(403)
    expect(await isMember(CANDIDATE)).toBe(false)
  })
})

describe('guessing accounts through the add-member request', () => {
  const LIMIT = RATE_LIMITS['projects/members/add'].limit

  async function exhaustGuesses() {
    for (let i = 0; i < LIMIT; i++) {
      expect((await add(OWNER, { identifier: `dir-guess-${i}` })).status).toBe(404)
    }
  }

  it('is cut off after the allowed number of wrong guesses', async () => {
    await exhaustGuesses()

    const { status, headers } = await add(OWNER, { identifier: 'dir-one-more' })

    expect(status).toBe(429)
    expect(Number(headers.get('Retry-After'))).toBeGreaterThan(0)
  })

  it('answers a right guess like a wrong one once cut off, and adds nobody', async () => {
    await exhaustGuesses()

    const wrong = await add(OWNER, { identifier: 'dir-one-more' })
    const right = await add(OWNER, { identifier: CANDIDATE })
    const rightEmail = await add(OWNER, { identifier: emailOf(SECOND) })

    expect(right.status).toBe(429)
    expect(right.body.error).toBe(wrong.body.error)
    expect(rightEmail.status).toBe(429)
    expect(await isMember(CANDIDATE)).toBe(false)
    expect(await isMember(SECOND)).toBe(false)
  })

  it('counts a guessed email address of an existing member like any wrong guess', async () => {
    for (let i = 0; i < LIMIT; i++) {
      expect((await add(OWNER, { identifier: emailOf(MEMBER) })).status).toBe(404)
    }

    expect((await add(OWNER, { identifier: emailOf(MEMBER) })).status).toBe(429)
  })

  it('does not count additions that succeed', async () => {
    // One guess short of the limit, then two real additions
    for (let i = 0; i < LIMIT - 1; i++) {
      await add(OWNER, { identifier: `dir-guess-${i}` })
    }

    expect((await add(OWNER, { identifier: CANDIDATE })).status).toBe(200)
    expect((await add(OWNER, { identifier: emailOf(SECOND) })).status).toBe(200)
    // The last wrong guess is still available, and it is the last
    expect((await add(OWNER, { identifier: 'dir-last-guess' })).status).toBe(404)
    expect((await add(OWNER, { identifier: WILD })).status).toBe(429)
  })

  it("is counted per person: one owner's guesses do not lock out a system admin", async () => {
    await exhaustGuesses()

    expect((await add(ADMIN, { identifier: CANDIDATE })).status).toBe(200)
  })

  it('counts wrong user ids as well', async () => {
    for (let i = 0; i < LIMIT; i++) {
      expect((await add(OWNER, { userId: `dir-no-such-id-${i}` })).status).toBe(404)
    }

    expect((await add(OWNER, { userId: CANDIDATE })).status).toBe(429)
    expect(await isMember(CANDIDATE)).toBe(false)
  })
})

describe('adding a member by user id', () => {
  it('still works for a project owner (re-adding a removed member, undo)', async () => {
    const { status, body } = await add(OWNER, { userId: CANDIDATE })

    expect(status).toBe(200)
    expect(body.user.username).toBe(CANDIDATE)
    expect(emailsIn(body)).toEqual([])
  })

  it('gives a project owner the fixed answer for an unknown or disabled account', async () => {
    const nobody = await add(OWNER, { identifier: 'dir-certainly-nobody' })

    const unknown = await add(OWNER, { userId: 'dir-no-such-id' })
    const disabled = await add(OWNER, { userId: DISABLED })

    expect(unknown).toMatchObject({ status: 404, body: nobody.body })
    expect(disabled).toMatchObject({ status: 404, body: nobody.body })
    expect(await isMember(DISABLED)).toBe(false)
  })
})

describe('a system admin adding a member', () => {
  it('adds directly, is told what is wrong, and is not rate limited', async () => {
    const LIMIT = RATE_LIMITS['projects/members/add'].limit
    for (let i = 0; i < LIMIT + 2; i++) {
      const miss = await add(ADMIN, { identifier: `dir-guess-${i}` })
      expect(miss.status).toBe(404)
    }

    const disabled = await add(ADMIN, { userId: DISABLED })
    expect(disabled.status).toBe(400)
    expect(disabled.body.error).toMatch(/disabled/i)

    const added = await add(ADMIN, { userId: CANDIDATE })
    expect(added.status).toBe(200)
    expect(added.body.user.email).toBe(emailOf(CANDIDATE))

    const byEmail = await add(ADMIN, { identifier: emailOf(SECOND) })
    expect(byEmail.status).toBe(200)
    expect(await isMember(SECOND)).toBe(true)
  })
})
