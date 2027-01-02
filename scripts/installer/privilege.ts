/**
 * The one way the installer runs something with `sudo` or changes the system
 * (installing PostgreSQL, creating a role as the postgres superuser, editing
 * pg_hba.conf).
 *
 * Nothing of that kind runs before the user has seen the exact commands and
 * answered yes to them. Express setup answers its other questions by itself,
 * but not this one: it runs none of these commands and prints them to be run
 * by hand. An approval covers the commands that were shown and no others.
 */

export interface PrivilegedCommand {
  /** Program and arguments. Run without a shell */
  argv: string[]
  /** Sent on standard input (a password never goes on the command line) */
  input?: string
  /** What the input is, for display: the input with anything secret replaced */
  inputDescription?: string
  /** Let the command use the terminal (package managers print progress and ask questions) */
  interactive?: boolean
}

export interface CommandResult {
  ok: boolean
  stdout: string
  stderr: string
}

export interface Approval {
  /** Run one of the approved commands. Throws for any other. */
  run(command: PrivilegedCommand): CommandResult
}

export interface PrivilegeGate {
  /**
   * Show the commands and ask for a yes.
   *
   * @returns the approval, or null when the step is skipped (express setup,
   * or the answer was not yes). The commands have then been printed for the
   * user to run by hand.
   */
  request(reason: string, commands: PrivilegedCommand[]): Promise<Approval | null>
}

function quoteArgument(argument: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(argument)) return argument
  // SQL is full of apostrophes: double quotes read better where they are safe
  if (argument.includes("'") && !/["$`\\!]/.test(argument)) return `"${argument}"`
  return `'${argument.replace(/'/g, `'\\''`)}'`
}

/** The command as it can be typed into a shell. Its input is described, never shown. */
export function formatCommand(command: PrivilegedCommand): string {
  const line = command.argv.map(quoteArgument).join(' ')
  if (command.input === undefined) return line
  return `${line}   <- on its input: ${command.inputDescription ?? '(text from the installer)'}`
}

function commandKey(command: PrivilegedCommand): string {
  return JSON.stringify([command.argv, command.input ?? null])
}

export function createPrivilegeGate(deps: {
  /** Express setup: never ask, never run */
  express: boolean
  /** Ask a question that only an explicit yes answers with true */
  confirm: (question: string) => Promise<boolean>
  exec: (command: PrivilegedCommand) => CommandResult
  print: (line: string) => void
}): PrivilegeGate {
  const { express, confirm, exec, print } = deps

  return {
    async request(reason, commands) {
      print('')
      print(reason)
      print(express ? 'To do this, run yourself:' : 'The installer would run:')
      for (const command of commands) print(`    ${formatCommand(command)}`)

      if (express) {
        print('Express setup does not run commands with sudo or change system files: skipped.')
        return null
      }

      if (!(await confirm('Run these commands now?'))) {
        print('Not run. You can run the commands above yourself.')
        return null
      }

      const approved = new Set(commands.map(commandKey))
      return {
        run(command) {
          if (!approved.has(commandKey(command))) {
            throw new Error(`Command was not approved: ${formatCommand(command)}`)
          }
          return exec(command)
        },
      }
    },
  }
}
