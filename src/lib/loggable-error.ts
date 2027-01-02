/**
 * Errors, fit for the server log.
 *
 * The message of a database error can quote what the query was given: Prisma
 * prints the arguments of a call it refuses (the text of a ticket, an email
 * address), PostgreSQL the row that collides. The message of a JSON syntax
 * error quotes the input. Those messages are left out; what remains says which
 * error it was and where it was thrown.
 *
 * No imports: the logger uses this, in the browser too. So Prisma's errors are
 * recognised by name.
 */

type Fields = Record<string, unknown>

/** True for an error of Prisma, its database adapter or node-postgres. */
export function isDatabaseError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const { name } = error
  return /^PrismaClient\w*Error$/.test(name) || name === 'DriverAdapterError' || 'severity' in error
}

/** The lines of the stack that say where, without the message above them. */
function stackFrames(error: Error): string | undefined {
  const { stack, message } = error
  const start = stack?.indexOf(message) ?? -1
  // A message that is not in the stack as it is may be there in another form
  if (!stack || start < 0) return undefined
  return stack
    .slice(start + message.length)
    .split('\n')
    .filter((line) => /^\s+at /.test(line))
    .join('\n')
}

function asFields(value: unknown): Fields {
  return typeof value === 'object' && value !== null ? (value as Fields) : {}
}

/** Only what has a value: the log is read by people. */
function present(fields: Fields): Fields {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))
}

function describeDatabaseError(error: Error): Fields {
  const { code, errorCode, meta } = error as Error & Fields
  const { modelName, driverAdapterError } = asFields(meta)
  // The adapter's account of it: codes and names of the schema, no values
  const { kind, originalCode, constraint } = asFields(asFields(driverAdapterError ?? error).cause)
  const database = present({ kind, originalCode, constraint })
  return present({
    name: error.name,
    code: code ?? errorCode,
    model: modelName,
    database: Object.keys(database).length > 0 ? database : undefined,
    stack: stackFrames(error),
  })
}

/**
 * What to log for a caught error. Use it wherever one is given to `console`
 * (`logger` does it itself): `console.error('Failed to x:', loggableError(error))`.
 */
export function loggableError(error: unknown, depth = 0): unknown {
  if (isDatabaseError(error)) return describeDatabaseError(error as Error)
  if (!(error instanceof Error)) return error
  if (error instanceof SyntaxError) return present({ name: error.name, stack: stackFrames(error) })
  if (error.cause === undefined || depth >= 5) return error

  const cause = loggableError(error.cause, depth + 1)
  if (cause === error.cause) return error
  const { name, message, stack } = error
  return { name, message, stack, cause }
}
