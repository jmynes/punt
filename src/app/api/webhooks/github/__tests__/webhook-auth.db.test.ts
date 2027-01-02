/**
 * Who the GitHub webhook endpoint listens to (real handler, real test
 * database; nothing is mocked).
 *
 * The endpoint is public: anyone can post to it. A push is processed only
 * when it is signed with the project's webhook secret, or when the project
 * has no secret and has opted in to unsigned webhooks. Everything else is
 * answered 401 with one and the same body, and changes nothing.
 */

import { createHmac } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { POST } from '../route'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const SECRET = 'puntwh_test-secret'

/** No secret, no opt-in: the state of a project that only set a repository URL. */
const PLAIN = { id: 'whauth-plain', key: 'WHPLAIN', repo: 'whauth/plain' }
/** No secret, opted in to unsigned webhooks. */
const OPTED_IN = { id: 'whauth-optin', key: 'WHOPTIN', repo: 'whauth/optin' }
/** A secret. */
const SIGNED = { id: 'whauth-signed', key: 'WHSIGNED', repo: 'whauth/signed' }
/** A secret, and the opt-in switched on as well. */
const BOTH = { id: 'whauth-both', key: 'WHBOTH', repo: 'whauth/both' }
const PROJECTS = [PLAIN, OPTED_IN, SIGNED, BOTH]

const USER = 'whauth-user'

const todo = (project: { id: string }) => `${project.id}-todo`
const done = (project: { id: string }) => `${project.id}-done`
const ticketOf = (project: { id: string }) => `${project.id}-ticket`

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: PROJECTS.map((p) => p.id) } } })
  await db.user.deleteMany({ where: { id: USER } })
}

beforeEach(async () => {
  await cleanup()
  await db.user.create({ data: { id: USER, username: USER, name: USER, passwordHash: 'x' } })
  for (const project of PROJECTS) {
    await db.project.create({
      data: {
        id: project.id,
        name: project.key,
        key: project.key,
        repositoryUrl: `https://github.com/${project.repo}`,
        webhookSecret: project === SIGNED || project === BOTH ? SECRET : null,
        acceptUnsignedWebhooks: project === OPTED_IN || project === BOTH,
      },
    })
    await db.column.createMany({
      data: [
        { id: todo(project), name: 'To Do', order: 0, projectId: project.id },
        { id: done(project), name: 'Done', order: 1, projectId: project.id },
      ],
    })
    await db.ticket.create({
      data: {
        id: ticketOf(project),
        number: 1,
        title: 'To be closed by a commit',
        order: 0,
        projectId: project.id,
        columnId: todo(project),
        creatorId: USER,
      },
    })
  }
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterAll(cleanup)

const sign = (body: string, secret = SECRET) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`

/** The body of a push whose one commit closes ticket 1 of the project. */
function pushBody(project: { key: string; repo: string }, repo = project.repo) {
  // Unusual but valid spacing: the signature covers these exact bytes
  return `{ "ref":"refs/heads/main",\n  "repository": {"full_name":"${repo}","html_url":"https://github.com/${repo}"},\n  "commits":[{"id":"abcdef1234567","message":"fixes ${project.key}-1"}] }`
}

async function deliver(body: string, headers: Record<string, string> = {}) {
  const response = await POST(
    new Request('http://localhost/api/webhooks/github', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'push', ...headers },
      body,
    }),
  )
  return { status: response.status, text: await response.text() }
}

const isClosed = async (project: { id: string }) =>
  (await db.ticket.findUniqueOrThrow({ where: { id: ticketOf(project) } })).columnId ===
  done(project)

describe('a project with no webhook secret', () => {
  it('rejects an unsigned push and changes nothing', async () => {
    const { status } = await deliver(pushBody(PLAIN))

    expect(status).toBe(401)
    expect(await isClosed(PLAIN)).toBe(false)
  })

  it('rejects a push that carries a signature: there is no secret it could match', async () => {
    const body = pushBody(PLAIN)
    for (const signature of [sign(body), sign(body, ''), `sha256=${'0'.repeat(64)}`]) {
      const { status } = await deliver(body, { 'X-Hub-Signature-256': signature })
      expect(status).toBe(401)
    }
    expect(await isClosed(PLAIN)).toBe(false)
  })

  it('processes an unsigned push once the project has opted in', async () => {
    const { status, text } = await deliver(pushBody(OPTED_IN))

    expect(status).toBe(200)
    expect(JSON.parse(text)).toMatchObject({ success: true, processed: 1 })
    expect(await isClosed(OPTED_IN)).toBe(true)
  })

  it('does not accept unsigned pushes by default', async () => {
    const created = await db.project.create({
      data: { id: 'whauth-default', name: 'Default', key: 'WHDEFAULT' },
    })
    try {
      expect(created.acceptUnsignedWebhooks).toBe(false)
    } finally {
      await db.project.delete({ where: { id: created.id } })
    }
  })
})

describe('a project with a webhook secret', () => {
  it('processes a push signed with the secret', async () => {
    const body = pushBody(SIGNED)
    const { status } = await deliver(body, { 'X-Hub-Signature-256': sign(body) })

    expect(status).toBe(200)
    expect(await isClosed(SIGNED)).toBe(true)
  })

  it.each([
    ['no signature', () => ({})],
    [
      'a signature made with another secret',
      (body: string) => ({
        'X-Hub-Signature-256': sign(body, 'puntwh_someone-elses'),
      }),
    ],
    [
      'a signature of the right length that is wrong',
      () => ({
        'X-Hub-Signature-256': `sha256=${'0'.repeat(64)}`,
      }),
    ],
    [
      'a signature that is too short',
      (body: string) => ({
        'X-Hub-Signature-256': sign(body).slice(0, 20),
      }),
    ],
    ['a signature that is not hex', () => ({ 'X-Hub-Signature-256': 'sha256=zz' })],
    ['an empty signature', () => ({ 'X-Hub-Signature-256': 'sha256=' })],
    [
      'the hash without its algorithm',
      (body: string) => ({
        'X-Hub-Signature-256': sign(body).slice('sha256='.length),
      }),
    ],
    [
      'only the legacy SHA-1 header',
      (body: string) => ({
        'X-Hub-Signature': `sha1=${createHmac('sha1', SECRET).update(body).digest('hex')}`,
      }),
    ],
  ])('rejects %s and changes nothing', async (_name, headers) => {
    const body = pushBody(SIGNED)
    const { status } = await deliver(body, headers(body))

    expect(status).toBe(401)
    expect(await isClosed(SIGNED)).toBe(false)
  })

  it('verifies the bytes that were sent, not a re-serialised copy', async () => {
    const body = pushBody(SIGNED)
    // The same JSON value with different spacing is a different message
    const reserialised = JSON.stringify(JSON.parse(body))
    expect(reserialised).not.toBe(body)

    const tampered = await deliver(reserialised, { 'X-Hub-Signature-256': sign(body) })
    expect(tampered.status).toBe(401)
    expect(await isClosed(SIGNED)).toBe(false)

    const genuine = await deliver(body, { 'X-Hub-Signature-256': sign(body) })
    expect(genuine.status).toBe(200)
  })

  it('still requires the signature when the project has also opted in to unsigned webhooks', async () => {
    const unsigned = await deliver(pushBody(BOTH))
    expect(unsigned.status).toBe(401)
    expect(await isClosed(BOTH)).toBe(false)

    const body = pushBody(BOTH)
    const signed = await deliver(body, { 'X-Hub-Signature-256': sign(body) })
    expect(signed.status).toBe(200)
    expect(await isClosed(BOTH)).toBe(true)
  })
})

describe('what a rejected request is told', () => {
  it('is the same whether the repository is unknown, unsigned-only or signed', async () => {
    const unknown = await deliver(pushBody(PLAIN, 'whauth/no-such-repository'))
    const noSecret = await deliver(pushBody(PLAIN))
    const noSignature = await deliver(pushBody(SIGNED))
    const badSignature = await deliver(pushBody(SIGNED), {
      'X-Hub-Signature-256': `sha256=${'0'.repeat(64)}`,
    })

    expect(unknown.status).toBe(401)
    for (const answer of [noSecret, noSignature, badSignature]) {
      expect(answer).toEqual(unknown)
    }
  })

  it('names no project and repeats nothing from the request', async () => {
    const { text } = await deliver(pushBody(SIGNED))

    expect(text).not.toContain(SIGNED.key)
    expect(text).not.toContain(SIGNED.repo)
    expect(JSON.parse(text)).toEqual({ error: expect.any(String), hint: expect.any(String) })
  })
})

describe('requests that are not a push', () => {
  it('are acknowledged without looking anything up', async () => {
    const { status, text } = await deliver(pushBody(SIGNED), { 'X-GitHub-Event': 'ping' })

    expect(status).toBe(200)
    expect(text).not.toContain(SIGNED.key)
    expect(await isClosed(SIGNED)).toBe(false)
  })
})

describe('the prefix of a webhook secret', () => {
  // Secrets were generated as `whsec_<32 hex>` until PUNT-475. Put together
  // here so that no scanner takes a made-up value for a provider's secret.
  const OLD_SECRET = ['whsec', '0123456789abcdef'.repeat(2)].join('_')

  it('does not matter: a secret generated with the old prefix still works', async () => {
    await db.project.update({ where: { id: SIGNED.id }, data: { webhookSecret: OLD_SECRET } })
    const body = pushBody(SIGNED)

    expect((await deliver(body, { 'X-Hub-Signature-256': sign(body) })).status).toBe(401)
    const { status } = await deliver(body, { 'X-Hub-Signature-256': sign(body, OLD_SECRET) })

    expect(status).toBe(200)
    expect(await isClosed(SIGNED)).toBe(true)
  })
})
