/**
 * Every upload the app makes names the project it is for: the server records
 * it with the file, and only that project's members can open the file.
 */

import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from '@/__tests__/utils/test-utils'

const apiFetch = vi.hoisted(() => vi.fn())

vi.mock('@/lib/base-path', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/base-path')>()),
  apiFetch,
}))

// The dialog is driven by the editor's state: here it is simply open
// One state object and one function per publisher, like the editor gives:
// the dialog resets its fields whenever the state object changes
const editor = vi.hoisted(() => ({ dialogState: { type: 'new' }, other: vi.fn() }))
const publishers = vi.hoisted(() => ({ insertImage: vi.fn() }))

vi.mock('@mdxeditor/editor', () => ({
  closeImageDialog$: 'closeImageDialog$',
  imageDialogState$: 'imageDialogState$',
  insertImage$: 'insertImage$',
  saveImage$: 'saveImage$',
  useCellValue: () => editor.dialogState,
  usePublisher: (cell: string) => (cell === 'insertImage$' ? publishers.insertImage : editor.other),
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
  publishers.insertImage.mockReset()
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

describe('the URL field of the image dialog', () => {
  const openDialog = () =>
    render(
      <UploadProjectContext.Provider value="PUNT">
        <CustomImageDialog />
      </UploadProjectContext.Provider>,
    )
  const urlField = () => screen.getByLabelText('Image URL') as HTMLInputElement
  const insert = () => userEvent.click(screen.getByRole('button', { name: 'Insert' }))

  it('inserts an image that was just uploaded, by its relative URL', async () => {
    openDialog()
    chooseFile(document.querySelector('input[type="file"]') as HTMLInputElement)
    await waitFor(() => expect(urlField().value).toBe(uploaded.url))

    // The browser accepts the field as it is: a relative URL is not a "URL"
    // to an <input type="url">, which blocked the form
    expect(urlField().checkValidity()).toBe(true)
    await insert()

    expect(publishers.insertImage).toHaveBeenCalledWith(
      expect.objectContaining({ src: uploaded.url }),
    )
  })

  it('inserts an image from another site', async () => {
    openDialog()
    await userEvent.type(urlField(), 'https://example.com/image.jpg')
    await insert()

    expect(publishers.insertImage).toHaveBeenCalledWith(
      expect.objectContaining({ src: 'https://example.com/image.jpg' }),
    )
  })

  it.each([
    ['a javascript: URL', 'javascript:alert(1)'],
    ['an inline SVG', 'data:image/svg+xml;base64,PHN2Zz4='],
    ['another path of the app', '/api/me'],
    ['plain text', 'not a url'],
  ])('refuses %s and says what is accepted', async (_name, value) => {
    openDialog()
    await userEvent.type(urlField(), value)
    await insert()

    expect(publishers.insertImage).not.toHaveBeenCalled()
    expect(screen.getByText(/starts with http:\/\/ or https:\/\//)).toBeInTheDocument()
  })
})
