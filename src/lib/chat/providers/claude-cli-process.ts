/**
 * Running the Claude CLI for one chat message.
 *
 * The program runs on the server with the credentials of the user who asked,
 * and what it does is decided by a model that reads text from users. So it gets
 * nothing it does not need:
 *
 * - Tools: an allow list. No built-in tool (`--tools=`, so a tool added by a
 *   later version is off too); only the tools of the PUNT MCP server, by a
 *   permission rule and without skipping permission checks. What the CLI
 *   reports at startup is checked against the same rule (`refusalReason`).
 * - Environment: the variables in `PASSED_ON` and nothing else of the server's.
 * - Configuration: none. Its home and configuration directories are new and
 *   empty, and setting files, hooks, plugins, skills and CLAUDE.md are off.
 * - Secrets and the prompt go through files only this account can read, the
 *   environment and stdin; never through an argument, which every local user
 *   can read in the process list.
 * - It runs in its own process group and its own directory. Both are gone when
 *   `runClaudeCli()` returns, however the run ended.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ClaudeCredentials, extractOAuthCredentials } from '@/lib/chat/encryption'
import { loggableError } from '@/lib/loggable-error'

/** Maximum agentic turns before stopping */
const MAX_TURNS = 20

/**
 * Inactivity timeout: resets on each output of the CLI, so a long answer that
 * is making progress is not stopped (PUNT-332)
 */
const INACTIVITY_TIMEOUT_MS = 180_000

/** The name of the PUNT MCP server in the configuration written for the CLI. */
const PUNT_SERVER = 'punt'
const PUNT_TOOL_PREFIX = `mcp__${PUNT_SERVER}__`
/**
 * The one built-in tool no option removes while there are others. It ends the
 * conversation and does nothing else.
 */
const END_CONVERSATION = 'EndConversation'

/**
 * The server's variables the CLI gets, when they are set: where programs are,
 * language and time zone, and how to reach the internet from this network.
 * Nothing that holds a secret of the app belongs here.
 */
const PASSED_ON = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
]

interface RunDirectories {
  home: string
  config: string
  tmp: string
  work: string
}

/** The whole environment of the CLI. */
export function cliEnvironment(
  directories: RunDirectories,
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of PASSED_ON) {
    const value = source[name]
    if (value) env[name] = value
  }
  return {
    ...env,
    HOME: directories.home,
    TMPDIR: directories.tmp,
    CLAUDE_CODE_TMPDIR: directories.tmp,
    CLAUDE_CONFIG_DIR: directories.config,
    // MCP servers get a baseline and their own `env`, not this environment
    CLAUDE_CODE_MCP_ALLOWLIST_ENV: '1',
    // The MCP servers and tools that come with a claude.ai account
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    CLAUDE_CODE_DISABLE_ARTIFACT: '1',
    // CLAUDE.md is also looked for in the directories above the working one
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    // Tool search is a built-in tool; without it all MCP tools are listed
    ENABLE_TOOL_SEARCH: 'false',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  }
}

/**
 * The arguments of the CLI. A version that does not know one of them exits
 * with "unknown option", which is what we want: see `TOO_OLD`.
 */
export function cliArguments(mcpConfigPath: string): string[] {
  return [
    '--print', // The prompt comes from stdin
    '--output-format=stream-json',
    '--verbose', // Required for stream-json with --print
    '--tools=', // No built-in tools
    `--allowedTools=${PUNT_TOOL_PREFIX}*`,
    '--permission-mode=dontAsk', // Deny whatever is not allowed above
    '--permission-prompts=none',
    '--restricted', // No user, project or local settings; refuses to skip permissions
    '--setting-sources=',
    '--strict-mcp-config', // No MCP server but those in the file
    `--mcp-config=${mcpConfigPath}`,
    '--disable-slash-commands', // No skills, no commands
    '--no-chrome',
    '--no-session-persistence',
    `--max-turns=${MAX_TURNS}`,
  ]
}

/**
 * What is written to the CLI's credentials file: the sign-in, field by field.
 *
 * The rest of the uploaded file is left out. In particular the tokens of other
 * MCP servers (`mcpOAuth`): the CLI uses a token only for a server that is
 * configured, and only PUNT's own server is.
 */
export function cliCredentials(credentials: ClaudeCredentials) {
  const oauth = extractOAuthCredentials(credentials)
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined)
  return {
    claudeAiOauth: {
      accessToken: text(oauth.accessToken),
      refreshToken: text(oauth.refreshToken),
      expiresAt: typeof oauth.expiresAt === 'number' ? oauth.expiresAt : undefined,
      scopes: Array.isArray(oauth.scopes)
        ? oauth.scopes.filter((scope) => typeof scope === 'string')
        : undefined,
      subscriptionType: text(oauth.subscriptionType),
      rateLimitTier: text(oauth.rateLimitTier),
    },
  }
}

/**
 * The MCP servers of the run: PUNT's own, when the user has a key for it.
 * Nothing in here comes from the uploaded credentials, which could otherwise
 * name a command to run on this server.
 */
export function cliMcpConfig(mcpApiKey: string | null) {
  if (!mcpApiKey) return { mcpServers: {} }
  const mcpDir = join(process.cwd(), 'mcp')
  return {
    mcpServers: {
      [PUNT_SERVER]: {
        type: 'stdio',
        // Node itself rather than pnpm, which wants its own home directory
        command: process.execPath,
        args: [
          '--import',
          join(mcpDir, 'node_modules', 'tsx', 'dist', 'loader.mjs'),
          join(mcpDir, 'src', 'index.ts'),
        ],
        env: {
          // With both set the MCP server reads neither .env nor a credentials file
          PUNT_API_KEY: mcpApiKey,
          PUNT_API_URL: process.env.PUNT_API_URL || 'http://localhost:3000',
        },
      },
    },
  }
}

const TOO_OLD =
  'The Claude CLI on this server is too old for the chat. Ask your administrator to update it.'
const NOT_RESTRICTED =
  'The Claude CLI on this server did not start with the restrictions the chat needs, so it was stopped. Ask your administrator to check its version and configuration.'

/**
 * Why a run must not go on, judged by what the CLI says about itself in its
 * first event: it must have PUNT's tools and no others.
 */
export function refusalReason(event: Record<string, unknown>): string | null {
  if (event.type !== 'system' || event.subtype !== 'init') return null
  const { tools, permissionMode } = event
  const onlyPuntTools =
    Array.isArray(tools) &&
    tools.every(
      (tool) =>
        typeof tool === 'string' &&
        (tool.startsWith(PUNT_TOOL_PREFIX) || tool === END_CONVERSATION),
    )
  return onlyPuntTools && permissionMode === 'dontAsk' ? null : NOT_RESTRICTED
}

/** End the CLI and everything it started. */
function killTree(proc: ChildProcess) {
  if (proc.pid === undefined) return
  try {
    // Negative: the process group, which `detached` made the CLI the leader of
    process.kill(-proc.pid, 'SIGKILL')
  } catch {
    // Nothing of it is left
  }
}

export interface ClaudeCliRun {
  prompt: string
  credentials: ClaudeCredentials
  mcpApiKey: string | null
  /** Called with each event of the CLI's JSON stream */
  onOutput: (event: Record<string, unknown>) => void
  /** For tests */
  inactivityTimeoutMs?: number
}

/** Run the CLI to its end. Returns what to tell the user when it failed. */
export async function runClaudeCli(run: ClaudeCliRun): Promise<string | null> {
  // Created with mode 0700
  const root = await mkdtemp(join(tmpdir(), 'punt-chat-'))
  try {
    const directories: RunDirectories = {
      home: join(root, 'home'),
      config: join(root, 'config'),
      tmp: join(root, 'tmp'),
      work: join(root, 'work'),
    }
    for (const directory of Object.values(directories)) await mkdir(directory, { mode: 0o700 })

    const mcpConfigPath = join(root, 'mcp.json')
    await writeFile(
      join(directories.config, '.credentials.json'),
      JSON.stringify(cliCredentials(run.credentials)),
      { mode: 0o600 },
    )
    await writeFile(mcpConfigPath, JSON.stringify(cliMcpConfig(run.mcpApiKey)), { mode: 0o600 })

    return await superviseCli(
      spawn('claude', cliArguments(mcpConfigPath), {
        cwd: directories.work,
        // A complete environment. The cast: Next.js declares NODE_ENV as always set
        env: cliEnvironment(directories) as NodeJS.ProcessEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      }),
      run,
    )
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 }).catch((error) => {
      console.error(
        '[Claude CLI] Could not remove the directory of a chat run:',
        loggableError(error),
      )
    })
  }
}

function superviseCli(
  proc: ChildProcess,
  { prompt, onOutput, inactivityTimeoutMs = INACTIVITY_TIMEOUT_MS }: ClaudeCliRun,
): Promise<string | null> {
  return new Promise((resolve) => {
    let buffer = ''
    let stderr = ''
    let failure: string | null = null
    let timeout: NodeJS.Timeout
    let stopped = false

    /** End the run now. What the CLI still says after this is not shown. */
    const stop = (reason: string) => {
      if (stopped) return
      stopped = true
      failure = reason
      killTree(proc)
      // `close` follows also when a process outside the group holds the pipes
      proc.stdout?.destroy()
      proc.stderr?.destroy()
    }

    const resetTimeout = () => {
      clearTimeout(timeout)
      timeout = setTimeout(
        () =>
          stop(
            `Request timed out after ${Math.round(INACTIVITY_TIMEOUT_MS / 60000)} minutes of inactivity`,
          ),
        inactivityTimeoutMs,
      )
    }
    resetTimeout()

    const handleLine = (line: string) => {
      if (stopped || !line.trim()) return
      let event: unknown
      try {
        event = JSON.parse(line)
      } catch {
        return // Not JSON: nothing for us
      }
      if (typeof event !== 'object' || event === null) return
      const output = event as Record<string, unknown>
      const refusal = refusalReason(output)
      if (refusal) {
        console.error('[Claude CLI] Stopped, unexpected tools or permissions:', {
          tools: output.tools,
          permissionMode: output.permissionMode,
        })
        stop(refusal)
        return
      }
      onOutput(output)
    }

    proc.stdout?.setEncoding('utf8')
    proc.stdout?.on('data', (chunk: string) => {
      resetTimeout()
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? '' // Keep the incomplete line
      for (const line of lines) handleLine(line)
    })

    proc.stderr?.setEncoding('utf8')
    proc.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(0, 2000)
    })

    proc.on('close', (code) => {
      clearTimeout(timeout)
      handleLine(buffer)
      // An MCP server can outlive the CLI
      killTree(proc)
      if (stderr.trim()) console.error('[Claude CLI stderr]:', stderr.trim())
      if (!failure && code !== 0) {
        failure = /unknown option/i.test(stderr)
          ? TOO_OLD
          : code === null
            ? 'The Claude CLI was stopped before it finished.'
            : `Claude CLI exited with code ${code}`
      }
      resolve(failure)
    })

    proc.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timeout)
      console.error('[Claude CLI] Could not start:', error.message)
      resolve(
        error.code === 'ENOENT'
          ? 'The Claude CLI is not installed on this server. Ask your administrator to install it.'
          : 'The Claude CLI could not be started. Ask your administrator to check the server log.',
      )
    })

    // A CLI that exits at once closes the pipe; `close` reports that
    proc.stdin?.on('error', () => {})
    proc.stdin?.end(prompt)
  })
}
