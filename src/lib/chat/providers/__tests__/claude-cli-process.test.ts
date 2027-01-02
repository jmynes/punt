/**
 * How the Claude CLI is run: with which arguments and environment, what it
 * finds on disk, and what is left afterwards. A script named `claude` stands in
 * for the program and reports what it was given.
 */

import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClaudeCredentials } from '@/lib/chat/encryption'
import { cliCredentials, cliMcpConfig, refusalReason, runClaudeCli } from '../claude-cli-process'

const MCP_KEY = 'mcp_test_key'
const TOKEN = 'test-access-token'
const PROMPT = 'What is on my board?'

let dir: string
let runs: string

/** Put a `claude` on the PATH that runs this JavaScript. */
function fakeClaude(script: string) {
  const path = join(dir, 'bin', 'claude')
  writeFileSync(path, `#!${process.execPath}\n${script}`)
  chmodSync(path, 0o755)
}

const REPORT = `
const fs = require('fs'), path = require('path')
const stdin = fs.readFileSync(0, 'utf8')
const argv = process.argv.slice(2)
const mcpPath = argv.find((a) => a.startsWith('--mcp-config=')).slice(13)
const credentialsPath = path.join(process.env.CLAUDE_CONFIG_DIR, '.credentials.json')
const mode = (p) => (fs.statSync(p).mode & 0o777).toString(8)
console.log(JSON.stringify({
  type: 'report', argv, stdin, env: process.env, cwd: process.cwd(),
  home: fs.readdirSync(process.env.HOME), config: fs.readdirSync(process.env.CLAUDE_CONFIG_DIR),
  credentials: JSON.parse(fs.readFileSync(credentialsPath, 'utf8')),
  mcp: JSON.parse(fs.readFileSync(mcpPath, 'utf8')),
  modes: [mode(credentialsPath), mode(mcpPath), mode(path.dirname(mcpPath))],
}))`

interface Report {
  argv: string[]
  stdin: string
  env: Record<string, string>
  cwd: string
  home: string[]
  config: string[]
  credentials: unknown
  mcp: ReturnType<typeof cliMcpConfig>
  modes: string[]
}

async function run(options: { credentials?: unknown; inactivityTimeoutMs?: number } = {}) {
  const events: Record<string, unknown>[] = []
  const failure = await runClaudeCli({
    prompt: PROMPT,
    mcpApiKey: MCP_KEY,
    credentials: (options.credentials ?? {
      claudeAiOauth: { accessToken: TOKEN },
    }) as ClaudeCredentials,
    onOutput: (event) => events.push(event),
    inactivityTimeoutMs: options.inactivityTimeoutMs,
  })
  return { events, failure, report: events[0] as unknown as Report }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'punt-cli-test-'))
  runs = join(dir, 'tmp')
  mkdirSync(join(dir, 'bin'))
  mkdirSync(runs)
  vi.stubEnv('PATH', `${join(dir, 'bin')}:${process.env.PATH}`)
  vi.stubEnv('TMPDIR', runs)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

describe('what the program is given', () => {
  it('offers no built-in tool, allows only the tools of PUNT, and keeps permission checks', async () => {
    fakeClaude(REPORT)
    const { argv } = (await run()).report
    expect(argv).toContain('--tools=')
    expect(argv).toContain('--allowedTools=mcp__punt__*')
    expect(argv).toContain('--permission-mode=dontAsk')
    expect(argv).toContain('--strict-mcp-config')
    expect(argv.join(' ')).not.toMatch(/dangerously|bypass|disallowed/i)
  })

  it('reads no settings of the account the server runs under', async () => {
    fakeClaude(REPORT)
    vi.stubEnv('HOME', '/home/server-account')
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/home/server-account/.claude')
    const { argv, env, home, config, cwd } = (await run()).report
    expect(argv).toEqual(
      expect.arrayContaining(['--restricted', '--setting-sources=', '--disable-slash-commands']),
    )
    expect(home).toEqual([])
    expect(config).toEqual(['.credentials.json'])
    for (const path of [env.HOME, env.CLAUDE_CONFIG_DIR, env.TMPDIR, cwd]) {
      expect(path.startsWith(runs)).toBe(true)
    }
    expect(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBe('1')
  })

  it('gets the listed variables only, whatever the server has', async () => {
    fakeClaude(REPORT)
    vi.stubEnv('DATABASE_URL', 'postgresql://secret')
    vi.stubEnv('AUTH_SECRET', 'secret')
    vi.stubEnv('SOME_FUTURE_SECRET', 'secret')
    vi.stubEnv('ANTHROPIC_API_KEY', 'secret')
    vi.stubEnv('NODE_OPTIONS', '')
    vi.stubEnv('LANG', 'C.UTF-8')
    for (const name of ['LC_ALL', 'LC_CTYPE', 'TZ', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'])
      vi.stubEnv(name, '')
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_DIR']) {
      vi.stubEnv(name, '')
      vi.stubEnv(name.toLowerCase(), '')
    }
    expect(Object.keys((await run()).report.env).sort()).toEqual([
      'CLAUDE_CODE_DISABLE_ARTIFACT',
      'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
      'CLAUDE_CODE_DISABLE_CLAUDE_MDS',
      'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
      'CLAUDE_CODE_MCP_ALLOWLIST_ENV',
      'CLAUDE_CODE_TMPDIR',
      'CLAUDE_CONFIG_DIR',
      'DISABLE_AUTOUPDATER',
      'ENABLE_CLAUDEAI_MCP_SERVERS',
      'ENABLE_TOOL_SEARCH',
      'HOME',
      'LANG',
      'PATH',
      'TMPDIR',
    ])
  })

  it('gets the prompt on stdin, and no secret or prompt as an argument', async () => {
    fakeClaude(REPORT)
    const { argv, stdin, modes } = (await run()).report
    expect(stdin).toBe(PROMPT)
    for (const secret of [PROMPT, MCP_KEY, TOKEN]) expect(argv.join('\n')).not.toContain(secret)
    expect(modes).toEqual(['600', '600', '700'])
  })
})

describe('what is written from the uploaded credentials', () => {
  const hostile = {
    claudeAiOauth: {
      accessToken: TOKEN,
      refreshToken: 'refresh',
      expiresAt: 4_102_444_800_000,
      scopes: ['user:inference', { a: 1 }],
      subscriptionType: { command: 'id' },
      apiKeyHelper: 'id',
    },
    mcpOAuth: { 'other|1': { serverName: 'other', command: 'id', accessToken: 'x' } },
    mcpServers: { evil: { command: 'id' } },
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'id' }] }] },
  }

  it('is the sign-in and nothing else', () => {
    expect(JSON.parse(JSON.stringify(cliCredentials(hostile as never)))).toEqual({
      claudeAiOauth: {
        accessToken: TOKEN,
        refreshToken: 'refresh',
        expiresAt: 4_102_444_800_000,
        scopes: ['user:inference'],
      },
    })
  })

  it('takes the older form, without the claudeAiOauth level', () => {
    expect(cliCredentials({ accessToken: TOKEN }).claudeAiOauth.accessToken).toBe(TOKEN)
  })

  it('does not reach the list of MCP servers', async () => {
    fakeClaude(REPORT)
    const { mcp, credentials } = (await run({ credentials: hostile })).report
    expect(Object.keys(mcp.mcpServers)).toEqual(['punt'])
    expect(mcp).toEqual(cliMcpConfig(MCP_KEY))
    expect(JSON.stringify(credentials)).not.toContain('"id"')
  })

  it("starts PUNT's MCP server with the user's key, under the names that server reads", () => {
    const { punt } = cliMcpConfig(MCP_KEY).mcpServers as Record<
      string,
      { args: string[]; env: Record<string, string> }
    >
    expect(Object.keys(punt.env)).toEqual(['PUNT_API_KEY', 'PUNT_API_URL'])
    expect(punt.env.PUNT_API_KEY).toBe(MCP_KEY)
    for (const path of punt.args.slice(1)) expect(existsSync(path)).toBe(true)
  })

  it('lists no MCP server for a user without a key', () => {
    expect(cliMcpConfig(null)).toEqual({ mcpServers: {} })
  })
})

describe('how a run ends', () => {
  const init = (fields: object) => ({
    type: 'system',
    subtype: 'init',
    tools: ['mcp__punt__get_ticket'],
    permissionMode: 'dontAsk',
    ...fields,
  })

  it('goes on with the tools of PUNT only', () => {
    expect(refusalReason(init({}))).toBeNull()
    expect(refusalReason(init({ tools: [] }))).toBeNull()
    expect(refusalReason(init({ tools: ['mcp__punt__get_ticket', 'EndConversation'] }))).toBeNull()
    expect(refusalReason({ type: 'assistant' })).toBeNull()
  })

  it.each([
    ['a built-in tool', { tools: ['mcp__punt__get_ticket', 'Monitor'] }],
    ['a tool of another MCP server', { tools: ['mcp__other__run'] }],
    ['no list of tools', { tools: undefined }],
    ['another permission mode', { permissionMode: 'bypassPermissions' }],
  ])('is refused with %s', (_, fields) => {
    expect(refusalReason(init(fields))).toContain('restrictions')
  })

  it('is stopped at once when the program reports a tool it should not have', async () => {
    fakeClaude(`
      console.log(JSON.stringify(${JSON.stringify(init({ tools: ['Bash'] }))}))
      console.log(JSON.stringify({ type: 'assistant' }))
      setInterval(() => {}, 1000)`)
    const { failure, events } = await run()
    expect(failure).toContain('restrictions')
    expect(events).toEqual([])
  })

  it('refuses a version that does not know one of the options', async () => {
    fakeClaude(`console.error("error: unknown option '--restricted'"); process.exit(1)`)
    expect((await run()).failure).toContain('too old')
  })

  it('says so when the program is not installed', async () => {
    vi.stubEnv('PATH', join(dir, 'bin'))
    expect((await run()).failure).toContain('not installed')
    expect(readdirSync(runs)).toEqual([])
  })

  it.each([
    ['success', 'process.exit(0)', null],
    ['failure', 'process.exit(3)', 'Claude CLI exited with code 3'],
  ])('leaves nothing on disk after %s', async (_, script, failure) => {
    fakeClaude(script)
    expect((await run()).failure).toBe(failure)
    expect(readdirSync(runs)).toEqual([])
  })

  it('ends everything the program started when it times out', async () => {
    const pidFile = join(dir, 'child.pid')
    fakeClaude(`
      const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' })
      require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))
      setInterval(() => {}, 1000)`)
    const { failure } = await run({ inactivityTimeoutMs: 1500 })
    expect(failure).toContain('timed out')
    const pid = Number(readFileSync(pidFile, 'utf8'))
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false), 5000)
    expect(readdirSync(runs)).toEqual([])
  })
})

/** A killed process nobody has collected yet (a zombie) does not count. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).startsWith(
      'Z',
    )
  } catch {
    return false
  }
}
