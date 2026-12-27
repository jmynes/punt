import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GET, HEAD } from '../route'

describe('/uploads/[...path] route', () => {
  let projectDir: string

  beforeEach(async () => {
    // Upload routes write to <cwd>/public/uploads; point cwd at a sandbox.
    projectDir = await mkdtemp(join(tmpdir(), 'punt-uploads-route-'))
    await mkdir(join(projectDir, 'public', 'uploads', 'avatars'), { recursive: true })
    await writeFile(join(projectDir, 'public', 'uploads', 'avatars', 'a.webp'), 'avatar')
    await writeFile(join(projectDir, 'public', 'outside.txt'), 'outside')
    vi.spyOn(process, 'cwd').mockReturnValue(projectDir)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(projectDir, { recursive: true, force: true })
  })

  function context(path: string[]) {
    return { params: Promise.resolve({ path }) }
  }

  it('GET serves a file from public/uploads', async () => {
    const response = await GET(
      new Request('http://localhost/uploads/avatars/a.webp'),
      context(['avatars', 'a.webp']),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('image/webp')
    expect(await response.text()).toBe('avatar')
  })

  it('GET does not reach files in public/ outside uploads', async () => {
    const response = await GET(
      new Request('http://localhost/uploads/../outside.txt'),
      context(['..', 'outside.txt']),
    )

    expect(response.status).toBe(404)
  })

  it('HEAD reports the file without sending it', async () => {
    const response = await HEAD(
      new Request('http://localhost/uploads/avatars/a.webp', { method: 'HEAD' }),
      context(['avatars', 'a.webp']),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Length')).toBe('6')
    expect(response.body).toBeNull()
  })
})
