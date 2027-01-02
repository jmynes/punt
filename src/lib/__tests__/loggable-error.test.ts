import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { inspect } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Prisma } from '@/generated/prisma/client'
import { handleApiError } from '../api-utils'
import { loggableError } from '../loggable-error'
import { logger } from '../logger'
import { createPrismaClient } from '../prisma-client'

const TEXT = 'Secret text\n    at a place the user wrote about'

/** What Prisma throws before it asks the database: its message quotes the query. */
async function validationError(text = TEXT): Promise<Error> {
  const client = createPrismaClient('postgresql://nobody@127.0.0.1:1/none')
  const error = await client.ticket
    .update({ where: { id: 'x' }, data: { description: text, storyPoints: 'many' as never } })
    .catch((e: Error) => e)
  return error as Error
}

const databaseError = () =>
  new Prisma.PrismaClientKnownRequestError(`Invalid invocation: ${TEXT}`, {
    code: 'P2003',
    clientVersion: '7',
    meta: {
      modelName: 'Ticket',
      driverAdapterError: {
        cause: {
          kind: 'ForeignKeyConstraintViolation',
          originalCode: '23503',
          originalMessage: TEXT,
          constraint: { index: 'Ticket_sprintId_fkey' },
        },
      },
    },
  })

const shown = (value: unknown) => inspect(value, { depth: 20 })

afterEach(() => vi.restoreAllMocks())

describe('loggableError', () => {
  it('drops the message of a Prisma error, which quotes the query', async () => {
    const error = await validationError()
    expect(error.message).toContain('Secret text')
    const safe = loggableError(error)
    expect(safe).toMatchObject({ name: 'PrismaClientValidationError' })
    expect(shown(safe)).not.toMatch(/Secret|the user wrote/)
  })

  it('keeps what tells one database error from another, and where it was thrown', () => {
    const safe = loggableError(databaseError())
    expect(safe).toMatchObject({
      name: 'PrismaClientKnownRequestError',
      code: 'P2003',
      model: 'Ticket',
      database: {
        kind: 'ForeignKeyConstraintViolation',
        originalCode: '23503',
        constraint: { index: 'Ticket_sprintId_fkey' },
      },
      stack: expect.stringContaining('loggable-error.test.ts'),
    })
    expect(shown(safe)).not.toMatch(/Secret|the user wrote/)
  })

  it('drops the detail of a PostgreSQL error, which quotes the row', () => {
    const error = Object.assign(new Error(TEXT), {
      name: 'error',
      severity: 'ERROR',
      code: '23505',
      detail: 'Key (email)=(ada@example.com) already exists.',
    })
    const safe = loggableError(error)
    expect(safe).toMatchObject({ name: 'error', code: '23505' })
    expect(shown(safe)).not.toMatch(/Secret|ada@/)
  })

  it('drops the message of a JSON syntax error, which quotes the input', () => {
    let error: unknown
    try {
      JSON.parse('Secret')
    } catch (e) {
      error = e
    }
    expect(shown(error)).toContain('Secret')
    expect(loggableError(error)).toMatchObject({ name: 'SyntaxError' })
    expect(shown(loggableError(error))).not.toContain('Secret')
  })

  it('looks into the cause of another error', () => {
    const safe = loggableError(new Error('import failed', { cause: databaseError() }))
    expect(shown(safe)).toContain('import failed')
    expect(shown(safe)).toContain('P2003')
    expect(shown(safe)).not.toContain('Secret')
  })

  it('leaves any other error as it is', () => {
    const error = new Error('boom')
    expect(loggableError(error)).toBe(error)
    expect(loggableError('text')).toBe('text')
  })
})

describe('where errors are logged', () => {
  it('handleApiError does not log the query', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(handleApiError(await validationError(), 'update ticket').status).toBe(500)
    expect(shown(log.mock.calls)).toContain('PrismaClientValidationError')
    expect(shown(log.mock.calls)).not.toContain('Secret')
  })

  it('handleApiError does not take the text in a query for a refusal', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = handleApiError(await validationError('403 Forbidden'), 'update ticket')
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Internal server error' })
  })

  it('the logger does not log the query, as error or in the data', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const error = await validationError()
    logger.error('failed', error)
    logger.error('failed', undefined, { error })
    expect(shown(log.mock.calls)).toContain('PrismaClientValidationError')
    expect(shown(log.mock.calls)).not.toContain('Secret')
  })

  it('no server code hands a caught error to the console as it is', () => {
    const root = path.resolve(__dirname, '../../..')
    const files = ['src/app/api', 'src/lib'].flatMap((dir) =>
      readdirSync(path.join(root, dir), { recursive: true, encoding: 'utf8' })
        .map((file) => path.join(dir, file))
        // src/lib/actions runs in the browser
        .filter((file) => file.endsWith('.ts') && !/__tests__|^src\/lib\/actions\//.test(file)),
    )
    const raw = files.filter((file) =>
      /console\.\w+\(\s*(?:'[^'\n]*'|`[^`]*`),\s*(error|err|e|\w+Error),?\s*\)|catch\(console\./.test(
        readFileSync(path.join(root, file), 'utf8'),
      ),
    )
    expect(raw).toEqual([])
  })
})
