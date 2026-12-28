import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@/__tests__/utils/test-utils'
import { apiFetch } from '@/lib/base-path'
import { LABEL_COLORS } from '@/lib/constants'
import { showToast } from '@/lib/toast'
import { useSettingsStore } from '@/stores/settings-store'
import { AvatarColorCard } from '../avatar-color-card'

vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: vi.fn(() => 'tab-1') }))
vi.mock('@/lib/toast', () => ({
  showToast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}))

const mockApiFetch = vi.mocked(apiFetch)

function renderCard(avatarColor: string | null = null) {
  const onUserUpdate = vi.fn()
  const onSessionUpdate = vi.fn().mockResolvedValue(undefined)
  render(
    <AvatarColorCard
      user={{ id: 'user-1', avatarColor }}
      displayName="Ada Lovelace"
      onUserUpdate={onUserUpdate}
      onSessionUpdate={onSessionUpdate}
    />,
  )
  return { onUserUpdate, onSessionUpdate }
}

const saveButton = () => screen.getByRole('button', { name: 'Save avatar color' })

describe('AvatarColorCard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApiFetch.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }))
  })

  it('saves the picked color through PATCH /api/me', async () => {
    const picked = LABEL_COLORS[3]
    const { onUserUpdate, onSessionUpdate } = renderCard()

    await userEvent.click(screen.getByTitle(picked))
    await userEvent.click(saveButton())

    await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(1))
    const [url, init] = mockApiFetch.mock.calls[0]
    expect(url).toBe('/api/me')
    expect(init?.method).toBe('PATCH')
    expect(JSON.parse(init?.body as string)).toEqual({ avatarColor: picked })
    expect(onUserUpdate).toHaveBeenCalledWith({ avatarColor: picked })
    await waitFor(() => expect(onSessionUpdate).toHaveBeenCalled())
    expect(showToast.success).toHaveBeenCalledWith('Avatar color updated')
  })

  it('does not send anything until the save button is pressed', async () => {
    renderCard()

    await userEvent.click(screen.getByTitle(LABEL_COLORS[3]))

    expect(mockApiFetch).not.toHaveBeenCalled()
  })

  it('keeps the save button disabled until a different color is picked', async () => {
    const saved = LABEL_COLORS[1]
    renderCard(saved)

    expect(saveButton()).toBeDisabled()

    await userEvent.click(screen.getByTitle(saved))
    expect(saveButton()).toBeDisabled()

    await userEvent.click(screen.getByTitle(LABEL_COLORS[2]))
    expect(saveButton()).toBeEnabled()
  })

  it('rolls the optimistic color back and reports the error when the save fails', async () => {
    mockApiFetch.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Invalid color' }), { status: 400 }),
    )
    const saved = LABEL_COLORS[1]
    const { onUserUpdate, onSessionUpdate } = renderCard(saved)

    await userEvent.click(screen.getByTitle(LABEL_COLORS[2]))
    await userEvent.click(saveButton())

    await waitFor(() => expect(showToast.error).toHaveBeenCalledWith('Invalid color'))
    expect(onUserUpdate).toHaveBeenLastCalledWith({ avatarColor: saved })
    expect(onSessionUpdate).not.toHaveBeenCalled()
  })

  it('resets to the default color', async () => {
    const { onUserUpdate } = renderCard(LABEL_COLORS[1])

    await userEvent.click(screen.getByRole('button', { name: 'Reset to default' }))

    await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(1))
    expect(JSON.parse(mockApiFetch.mock.calls[0][1]?.body as string)).toEqual({
      avatarColor: null,
    })
    expect(onUserUpdate).toHaveBeenCalledWith({ avatarColor: null })
    await waitFor(() =>
      expect(showToast.success).toHaveBeenCalledWith('Avatar color reset to default'),
    )
  })

  describe("the picker's swatch button", () => {
    beforeEach(() => {
      useSettingsStore.setState({ customColors: [] })
    })

    it('is labelled "Add swatch", leaving "Save avatar color" as the only save action', () => {
      renderCard()

      expect(screen.getByRole('button', { name: 'Add swatch' })).toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: /save/i })).toEqual([saveButton()])
    })

    it('adds the current color to the swatches without saving the avatar color', async () => {
      renderCard()

      await userEvent.clear(screen.getByPlaceholderText('#000000'))
      await userEvent.type(screen.getByPlaceholderText('#000000'), '#123abc')
      await userEvent.click(screen.getByRole('button', { name: 'Add swatch' }))

      expect(useSettingsStore.getState().customColors).toEqual(['#123abc'])
      expect(mockApiFetch).not.toHaveBeenCalled()
      // The avatar color is still pending: the real save button is now enabled
      expect(saveButton()).toBeEnabled()
    })
  })
})
