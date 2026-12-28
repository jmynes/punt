'use client'

import { AlertTriangle, Loader2, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ReauthDialog } from '@/components/profile/reauth-dialog'
import { ColorPickerBody } from '@/components/tickets/label-select'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { useDeleteProject, useUpdateProject } from '@/hooks/queries/use-projects'
import { LABEL_COLORS } from '@/lib/constants'
import { isDemoMode } from '@/lib/demo/demo-config'
import { showToast } from '@/lib/toast'
import { useProjectsStore } from '@/stores/projects-store'
import { useUIStore } from '@/stores/ui-store'

interface FormData {
  name: string
  key: string
  description: string
  color: string
}

export function EditProjectDialog() {
  const { editProjectOpen, editProjectId, closeEditProject } = useUIStore()
  const { getProject } = useProjectsStore()
  const updateProject = useUpdateProject()
  const deleteProject = useDeleteProject()
  const [formData, setFormData] = useState<FormData>({
    name: '',
    key: '',
    description: '',
    color: LABEL_COLORS[0],
  })
  const [originalKey, setOriginalKey] = useState('')
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [showDeleteReauth, setShowDeleteReauth] = useState(false)
  const [deleteConfirmText, setDeleteConfirmText] = useState('')
  const resetTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const keyChanged = formData.key !== originalKey && originalKey !== ''

  // Load project data when dialog opens
  useEffect(() => {
    if (editProjectOpen && editProjectId) {
      // Cancel any pending reset from a previous close
      if (resetTimeoutRef.current) {
        clearTimeout(resetTimeoutRef.current)
        resetTimeoutRef.current = null
      }
      const project = getProject(editProjectId)
      if (project) {
        setFormData({
          name: project.name,
          key: project.key,
          description: project.description || '',
          color: project.color,
        })
        setOriginalKey(project.key)
      }
    }
  }, [editProjectOpen, editProjectId, getProject])

  const handleClose = useCallback(() => {
    closeEditProject()
    // Reset form after close animation
    resetTimeoutRef.current = setTimeout(() => {
      resetTimeoutRef.current = null
      setFormData({
        name: '',
        key: '',
        description: '',
        color: LABEL_COLORS[0],
      })
      setOriginalKey('')
    }, 200)
  }, [closeEditProject])

  const handleSubmit = useCallback(async () => {
    if (!editProjectId) return

    // Validate
    if (!formData.name.trim()) {
      return
    }

    updateProject.mutate(
      {
        id: editProjectId,
        name: formData.name.trim(),
        ...(keyChanged && { key: formData.key.toUpperCase() }),
        description: formData.description.trim() || undefined,
        color: formData.color,
      },
      {
        onSuccess: () => {
          const newKey = keyChanged ? formData.key.toUpperCase() : originalKey
          showToast.success('Project updated', {
            description: `${formData.name.trim()} (${newKey})`,
            duration: 4000,
          })
          handleClose()
        },
        onError: (error) => {
          showToast.error('Failed to update project', {
            description: error.message,
          })
        },
      },
    )
  }, [editProjectId, formData, keyChanged, originalKey, updateProject, handleClose])

  const handleDeleteConfirmed = useCallback(() => {
    if (!editProjectId) return

    const project = getProject(editProjectId)
    if (!project) return

    setShowDeleteConfirm(false)

    // In demo mode, skip reauth and delete directly
    if (isDemoMode()) {
      deleteProject.mutate(
        { id: editProjectId },
        {
          onSuccess: () => {
            showToast.success('Project deleted', {
              description: project.name,
              duration: 4000,
            })
            handleClose()
          },
          onError: (error) => {
            showToast.error('Failed to delete project', {
              description: error.message,
            })
          },
        },
      )
    } else {
      setShowDeleteReauth(true)
    }
  }, [editProjectId, getProject, deleteProject, handleClose])

  const handleDeleteWithReauth = useCallback(
    async (password: string, totpCode?: string, isRecoveryCode?: boolean) => {
      if (!editProjectId) return

      const project = getProject(editProjectId)
      if (!project) return

      // A refusal (wrong password) rejects this call: the password dialog
      // shows it and stays open. No `onError` that throws it again: an error
      // thrown from a mutation callback is caught by nobody.
      await deleteProject.mutateAsync(
        {
          id: editProjectId,
          confirmPassword: password,
          totpCode,
          isRecoveryCode,
        },
        {
          onSuccess: () => {
            showToast.success('Project deleted', {
              description: project.name,
              duration: 4000,
            })
            handleClose()
          },
        },
      )
    },
    [editProjectId, getProject, deleteProject, handleClose],
  )

  const isValid = formData.name.trim().length > 0 && formData.key.length > 0
  const isPending = updateProject.isPending || deleteProject.isPending

  return (
    <>
      <Dialog open={editProjectOpen} onOpenChange={(open) => !open && handleClose()}>
        <DialogContent className="sm:max-w-md bg-zinc-950 border-zinc-800">
          <DialogHeader>
            <DialogTitle className="text-xl text-zinc-100">Edit Project</DialogTitle>
            <DialogDescription className="text-zinc-500">
              Update project details and settings.
            </DialogDescription>
          </DialogHeader>

          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (isValid && !isPending) handleSubmit()
            }}
          >
            <div className="space-y-4 py-4">
              {/* Project Name */}
              <div className="space-y-2">
                <Label htmlFor="edit-project-name" className="text-zinc-300">
                  Project Name <span className="text-red-500">*</span>
                </Label>
                <Input
                  id="edit-project-name"
                  value={formData.name}
                  onChange={(e) => setFormData((prev) => ({ ...prev, name: e.target.value }))}
                  placeholder="My Awesome Project"
                  className="bg-zinc-900 border-zinc-700 text-zinc-100 placeholder:text-zinc-600"
                  disabled={isPending}
                  autoFocus
                />
              </div>

              {/* Project Key */}
              <div className="space-y-2">
                <Label htmlFor="edit-project-key" className="text-zinc-300">
                  Project Key <span className="text-red-500">*</span>
                </Label>
                <Input
                  id="edit-project-key"
                  value={formData.key}
                  onChange={(e) =>
                    setFormData((prev) => ({
                      ...prev,
                      key: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''),
                    }))
                  }
                  maxLength={10}
                  className="bg-zinc-900 border-zinc-700 text-zinc-100 uppercase"
                  disabled={isPending}
                />
                {keyChanged ? (
                  <div className="flex items-start gap-2 p-3 rounded-md bg-amber-950/30 border border-amber-900/50">
                    <AlertTriangle className="h-4 w-4 text-amber-500 flex-shrink-0 mt-0.5" />
                    <div className="text-xs text-amber-200/80">
                      <p className="font-medium text-amber-400 mb-1">
                        Changing the project key will rename all tickets
                      </p>
                      <p>
                        {originalKey}-123 → {formData.key}-123
                      </p>
                      <p className="mt-1 text-amber-200/60">
                        External links and bookmarks to existing tickets will break.
                      </p>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-zinc-500">
                    1-10 characters. Used in ticket IDs (e.g., {formData.key}-123)
                  </p>
                )}
              </div>

              {/* Description */}
              <div className="space-y-2">
                <Label htmlFor="edit-project-description" className="text-zinc-300">
                  Description
                </Label>
                <Textarea
                  id="edit-project-description"
                  value={formData.description}
                  onChange={(e) =>
                    setFormData((prev) => ({ ...prev, description: e.target.value }))
                  }
                  placeholder="Brief description of this project..."
                  className="bg-zinc-900 border-zinc-700 text-zinc-100 placeholder:text-zinc-600 resize-none"
                  rows={3}
                  disabled={isPending}
                />
              </div>

              {/* Color */}
              <div className="space-y-2">
                <Label className="text-zinc-300">Project Color</Label>
                <ColorPickerBody
                  activeColor={formData.color}
                  onColorChange={(color) => setFormData((prev) => ({ ...prev, color }))}
                  isDisabled={isPending}
                />
              </div>
            </div>

            <DialogFooter className="flex-col sm:flex-row gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setShowDeleteConfirm(true)}
                disabled={isPending}
                className="border-red-900 text-red-500 hover:bg-red-950 hover:text-red-400 sm:mr-auto"
              >
                <Trash2 className="h-4 w-4 mr-2" />
                Delete
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={handleClose}
                disabled={isPending}
                className="border-zinc-700 text-zinc-300 hover:bg-zinc-800"
              >
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={!isValid || isPending}>
                {updateProject.isPending ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    Saving...
                  </>
                ) : (
                  'Save Changes'
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete confirmation dialog */}
      <AlertDialog
        open={showDeleteConfirm}
        onOpenChange={(open) => {
          setShowDeleteConfirm(open)
          if (!open) {
            setDeleteConfirmText('')
          }
        }}
      >
        <AlertDialogContent
          className="bg-zinc-950 border-zinc-800"
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            setTimeout(() => {
              const input = document.querySelector<HTMLInputElement>(
                '[data-slot="alert-dialog-content"] input[type="text"]',
              )
              input?.focus()
            }, 0)
          }}
        >
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault()
              if (deleteConfirmText === formData.name && !deleteProject.isPending)
                handleDeleteConfirmed()
            }}
          >
            <AlertDialogHeader>
              <AlertDialogTitle className="text-zinc-100">Delete Project?</AlertDialogTitle>
              <AlertDialogDescription asChild>
                <div className="space-y-4 text-zinc-400">
                  <p>
                    Are you sure you want to delete &quot;{formData.name}&quot;? This action cannot
                    be undone and will remove all associated tickets.
                  </p>
                  <div className="space-y-2">
                    <p className="text-sm text-zinc-300">
                      Type <span className="font-mono font-bold text-red-400">{formData.name}</span>{' '}
                      to confirm:
                    </p>
                    <Input
                      type="text"
                      value={deleteConfirmText}
                      onChange={(e) => setDeleteConfirmText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.stopPropagation()
                        }
                      }}
                      placeholder={`Type ${formData.name} to confirm`}
                      className="bg-zinc-900 border-zinc-700 text-zinc-100"
                      autoComplete="off"
                      disabled={deleteProject.isPending}
                    />
                  </div>
                </div>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel
                type="button"
                className="border-zinc-700 text-zinc-300 hover:bg-zinc-800"
                disabled={deleteProject.isPending}
              >
                Cancel
              </AlertDialogCancel>
              <Button
                type="submit"
                disabled={deleteProject.isPending || deleteConfirmText !== formData.name}
                className="bg-red-600 hover:bg-red-700 text-white disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {deleteProject.isPending ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    Deleting...
                  </>
                ) : (
                  'Delete Project'
                )}
              </Button>
            </AlertDialogFooter>
          </form>
        </AlertDialogContent>
      </AlertDialog>

      {/* Password reauthentication dialog */}
      <ReauthDialog
        open={showDeleteReauth}
        onOpenChange={setShowDeleteReauth}
        title="Confirm Project Deletion"
        description={`Enter your password to permanently delete "${formData.name}" and all its data.`}
        actionLabel="Delete Project"
        actionVariant="destructive"
        onConfirm={handleDeleteWithReauth}
      />
    </>
  )
}
