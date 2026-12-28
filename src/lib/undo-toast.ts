import { getEffectiveDuration, rawToast as toast } from '@/lib/toast'

type ToastKind = 'success' | 'error'

interface UndoRedoToastOptions {
  title: string
  description: React.ReactNode
  duration?: number
  /** Replace the toast with this id instead of showing another one */
  id?: string | number
}

/**
 * Show an informational toast notification.
 * Note: Undo/redo buttons have been removed from toasts.
 * Use Ctrl+Z / Ctrl+Y keyboard shortcuts for undo/redo operations.
 */
export function showUndoRedoToast(kind: ToastKind, opts: UndoRedoToastOptions) {
  const { title, description, duration = 5000, id } = opts

  const toastFn = kind === 'error' ? toast.error : toast.success
  const isError = kind === 'error'
  const effectiveDuration = getEffectiveDuration(duration, isError)

  const persistent = isError && !Number.isFinite(effectiveDuration)

  return toastFn(title, {
    ...(id !== undefined ? { id } : {}),
    description,
    duration: effectiveDuration,
    closeButton: persistent,
    cancel: persistent
      ? {
          label: 'Copy',
          onClick: () => {
            const desc = typeof description === 'string' ? description : ''
            const text = desc ? `${title}: ${desc}` : title
            void navigator.clipboard.writeText(text)
          },
        }
      : undefined,
  })
}
