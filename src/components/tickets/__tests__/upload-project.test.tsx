/**
 * Every upload the app makes names the project it is for: the server records
 * it with the file, and only that project's members can open the file.
 */

import { fireEvent, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from '@/__tests__/utils/test-utils'

const apiFetch = vi.hoisted(() => vi.fn())

vi.mock('@/lib/base-path', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/base-path')>()),
  apiFetch,
}))

// The dialog is driven by the editor's state: here it is simply open
vi.mock('@mdxeditor/editor', () => ({
  closeImageDialog$: 'closeImageDialog$',
  imageDialogState$: 'imageDialogState$',
  insertImage$: 'insertImage$',
  saveImage$: 'saveImage$',
  useCellValue: () => ({ type: 'new' }),
  usePublisher: () => vi.fn(),
}))

import { CustomImageDialog, UploadProjectContext } from '../custom-image-dialog'
import { FileUpload } from '../file-upload'

const uploaded = {
  id: 'upload-1',
  filename: 'shot-1700000000000-aaaaaa.png',
  originalName: 'shot.png',
  mimetype: 'image/png',
  size: 4,
  url: '/uploads/shot-1700000000000-aaaaaa.png',
  category: 'image',
}

beforeEach(() => {
  apiFetch.mockReset()
  apiFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      return new Response(JSON.stringify({ success: true, files: [uploaded] }), { status: 200 })
    }
    // GET /api/upload: the upload limits
    return new Response(
      JSON.stringify({
        allowedTypes: ['image/png'],
        maxSizes: { image: 1, video: 1, document: 1 },
        maxAttachmentsPerTicket: 20,
      }),
      { status: 200 },
    )
  })
})

/** The form of the one POST /api/upload that was sent. */
async function sentForm(): Promise<FormData> {
  await waitFor(() =>
    expect(apiFetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true),
  )
  const [url, init] = apiFetch.mock.calls.find(([, init]) => init?.method === 'POST') as [
    string,
    RequestInit,
  ]
  expect(url).toBe('/api/upload')
  return init.body as FormData
}

function chooseFile(input: HTMLInputElement) {
  const file = new File(['data'], 'shot.png', { type: 'image/png' })
  fireEvent.change(input, { target: { files: [file] } })
}

describe('the attachment drop zone', () => {
  it('uploads for the project it is given', async () => {
    const { container } = render(<FileUpload value={[]} onChange={vi.fn()} projectKey="PUNT" />)

    chooseFile(container.querySelector('input[type="file"]') as HTMLInputElement)

    const form = await sentForm()
    expect(form.get('projectId')).toBe('PUNT')
    expect(form.getAll('files')).toHaveLength(1)
  })

  it('names no project when it has none', async () => {
    const { container } = render(<FileUpload value={[]} onChange={vi.fn()} />)

    chooseFile(container.querySelector('input[type="file"]') as HTMLInputElement)

    expect((await sentForm()).has('projectId')).toBe(false)
  })
})

describe('the image dialog of the description editor', () => {
  it("uploads for the editor's project", async () => {
    render(
      <UploadProjectContext.Provider value="PUNT">
        <CustomImageDialog />
      </UploadProjectContext.Provider>,
    )

    chooseFile(document.querySelector('input[type="file"]') as HTMLInputElement)

    const form = await sentForm()
    expect(form.get('projectId')).toBe('PUNT')
    expect(form.getAll('files')).toHaveLength(1)
  })
})
