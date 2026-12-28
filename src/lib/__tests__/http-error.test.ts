import { describe, expect, it } from 'vitest'
import {
  HttpError,
  httpErrorFromResponse,
  isClientHttpError,
  MAX_QUERY_RETRIES,
  shouldRetryQuery,
} from '../http-error'

describe('shouldRetryQuery', () => {
  it.each([400, 401, 403, 404, 409, 429])('does not retry a %i answer', (status) => {
    expect(shouldRetryQuery(0, new HttpError(status, 'nope'))).toBe(false)
  })

  it.each([500, 502, 503])('retries a %i answer up to the limit', (status) => {
    const error = new HttpError(status, 'broken')
    expect(shouldRetryQuery(0, error)).toBe(true)
    expect(shouldRetryQuery(MAX_QUERY_RETRIES - 1, error)).toBe(true)
    expect(shouldRetryQuery(MAX_QUERY_RETRIES, error)).toBe(false)
  })

  it('retries an error without a status (network failure) up to the limit', () => {
    const error = new TypeError('Failed to fetch')
    expect(shouldRetryQuery(0, error)).toBe(true)
    expect(shouldRetryQuery(MAX_QUERY_RETRIES, error)).toBe(false)
  })
})

describe('isClientHttpError', () => {
  it('is true only for a numeric 4xx status', () => {
    expect(isClientHttpError(new HttpError(404, 'x'))).toBe(true)
    expect(isClientHttpError({ status: 403 })).toBe(true)
    expect(isClientHttpError(new HttpError(500, 'x'))).toBe(false)
    expect(isClientHttpError({ status: '404' })).toBe(false)
    expect(isClientHttpError(new Error('x'))).toBe(false)
    expect(isClientHttpError(null)).toBe(false)
  })
})

describe('httpErrorFromResponse', () => {
  it("uses the server's error text and the response status", async () => {
    const res = new Response(JSON.stringify({ error: 'Project not found' }), { status: 404 })
    const error = await httpErrorFromResponse(res, 'Failed to fetch members')
    expect(error).toBeInstanceOf(HttpError)
    expect(error.status).toBe(404)
    expect(error.message).toBe('Project not found')
  })

  it('falls back when the body has no error text or is not JSON', async () => {
    const empty = await httpErrorFromResponse(new Response('{}', { status: 403 }), 'Fallback')
    expect(empty.message).toBe('Fallback')
    expect(empty.status).toBe(403)

    const html = await httpErrorFromResponse(new Response('<html>', { status: 502 }), 'Fallback')
    expect(html.message).toBe('Fallback')
    expect(html.status).toBe(502)
  })
})
