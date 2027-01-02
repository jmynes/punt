'use client'

import { useMutation, useQuery } from '@tanstack/react-query'
import { signOut } from 'next-auth/react'
import type { ExportSizeEstimate } from '@/app/api/admin/database/export/estimate/route'
import type { ImportPreview } from '@/app/api/admin/database/preview/route'
import type { DatabaseStats } from '@/app/api/admin/database/stats/route'
import { apiFetch, withBasePath } from '@/lib/base-path'
import type { ImportResult } from '@/lib/database-import'
import { isDemoMode } from '@/lib/demo'
import { HttpError } from '@/lib/http-error'
import { showToast } from '@/lib/toast'

export type { DatabaseStats, ExportSizeEstimate, ImportPreview }

/**
 * Get current database statistics
 */
export function useDatabaseStats() {
  return useQuery({
    queryKey: ['database-stats'],
    queryFn: async (): Promise<DatabaseStats> => {
      if (isDemoMode()) {
        return {
          users: 3,
          projects: 2,
          tickets: 15,
          sprints: 4,
          labels: 8,
          columns: 8,
          comments: 0,
          attachments: 0,
          roles: 8,
          usersWithTotp: 0,
        }
      }

      const res = await apiFetch('/api/admin/database/stats')
      if (!res.ok) {
        throw new HttpError(res.status, 'Failed to fetch database stats')
      }
      return res.json()
    },
    staleTime: 30000, // 30 seconds
  })
}

/**
 * Get export size estimates broken down by category and project
 */
export function useExportEstimate() {
  return useQuery({
    queryKey: ['export-estimate'],
    queryFn: async (): Promise<ExportSizeEstimate> => {
      if (isDemoMode()) {
        return {
          projects: [],
          global: {
            userCount: 3,
            avatarSizeBytes: 150_000,
            unassignedFileSizeBytes: 0,
            logoSizeBytes: 0,
            systemSettingsBytes: 2000,
            estimatedBytes: 3200,
          },
          totals: {
            baseDataBytes: 10_000,
            attachmentBytes: 0,
            embeddedFileBytes: 0,
            logoBytes: 0,
            avatarBytes: 150_000,
            commentBytes: 0,
            activityBytes: 0,
            totalBytes: 160_000,
          },
        }
      }

      const res = await apiFetch('/api/admin/database/export/estimate')
      if (!res.ok) {
        throw new HttpError(res.status, 'Failed to fetch export estimate')
      }
      return res.json()
    },
    staleTime: 30000, // 30 seconds
  })
}

export interface ExportOptions {
  password?: string
  includeAttachments?: boolean
  includeAvatars?: boolean
  includeComments?: boolean
  includeActivities?: boolean
  excludeProjectIds?: string[]
  confirmPassword: string
  totpCode?: string
  isRecoveryCode?: boolean
}

/**
 * Export the database as JSON or ZIP
 */
export function useExportDatabase() {
  return useMutation({
    mutationFn: async (options: ExportOptions) => {
      if (isDemoMode()) {
        showToast.info('Database export is disabled in demo mode')
        return null
      }

      const res = await apiFetch('/api/admin/database/export', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(options),
      })

      if (!res.ok) {
        const error = await res.json()
        throw new Error(error.error || 'Failed to export database')
      }

      // Get the filename from Content-Disposition header
      const disposition = res.headers.get('Content-Disposition')
      const filenameMatch = disposition?.match(/filename="(.+)"/)
      const filename = filenameMatch?.[1] || 'punt-backup.zip'

      // Get content type to determine file type
      const contentType = res.headers.get('Content-Type') || ''
      const isZip = contentType.includes('zip')

      // Get the content as blob for ZIP or text for JSON
      if (isZip) {
        const blob = await res.blob()
        return { blob, filename, isZip: true }
      }

      const content = await res.text()
      return { content, filename, isZip: false }
    },
    onSuccess: (data) => {
      if (!data) return

      // Trigger download
      let blob: Blob
      if (data.isZip && 'blob' in data && data.blob) {
        blob = data.blob
      } else if ('content' in data && data.content) {
        blob = new Blob([data.content], { type: 'application/json' })
      } else {
        return
      }

      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = data.filename
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
      URL.revokeObjectURL(url)

      showToast.success('Database exported successfully')
    },
    onError: (err) => {
      showToast.error(err.message)
    },
  })
}

export interface PreviewDatabaseParams {
  content: string // Base64 encoded
  decryptionPassword?: string
}

/**
 * Preview a database backup (parse and validate without importing)
 */
export function usePreviewDatabase() {
  return useMutation({
    mutationFn: async (params: PreviewDatabaseParams): Promise<ImportPreview> => {
      if (isDemoMode()) {
        showToast.info('Database preview is disabled in demo mode')
        throw new Error('Demo mode')
      }

      const res = await apiFetch('/api/admin/database/preview', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(params),
      })

      if (!res.ok) {
        const error = await res.json()
        throw new Error(error.error || 'Failed to preview database')
      }

      return res.json()
    },
    onError: (err) => {
      if (err.message !== 'Demo mode') {
        // Don't show toast for preview errors - let the UI handle it
      }
    },
  })
}

export interface ImportDatabaseParams {
  content: string // Base64 encoded
  decryptionPassword?: string
  confirmPassword: string
  confirmText: string
  totpCode?: string
  isRecoveryCode?: boolean
}

/**
 * Import a database backup
 */
export function useImportDatabase() {
  return useMutation({
    mutationFn: async (params: ImportDatabaseParams): Promise<ImportResult> => {
      if (isDemoMode()) {
        showToast.info('Database import is disabled in demo mode')
        throw new Error('Demo mode')
      }

      const res = await apiFetch('/api/admin/database/import', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(params),
      })

      if (!res.ok) {
        const error = await res.json()
        throw new Error(error.error || 'Failed to import database')
      }

      return res.json()
    },
    onSuccess: (result) => {
      const total = Object.values(result.counts).reduce((sum, count) => sum + count, 0)
      const fileInfo =
        result.files.attachmentsRestored + result.files.avatarsRestored > 0
          ? `, ${result.files.attachmentsRestored + result.files.avatarsRestored} files`
          : ''
      showToast.success(`Database imported successfully (${total} records${fileInfo})`)
    },
    onError: (err) => {
      if (err.message !== 'Demo mode') {
        showToast.error(err.message)
      }
    },
  })
}

/**
 * Convert a File to base64 string
 */
export async function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      // Result is data:mime;base64,XXXX - extract just the base64 part
      const result = reader.result as string
      const base64 = result.split(',')[1]
      resolve(base64)
    }
    reader.onerror = reject
    reader.readAsDataURL(file)
  })
}

/**
 * Check if an export file is encrypted (client-side check for JSON files)
 */
export function checkIfExportEncrypted(content: string): boolean {
  try {
    const parsed = JSON.parse(content)
    return parsed?.encrypted === true
  } catch {
    return false
  }
}

/**
 * Check if content is a ZIP file (by checking first bytes)
 */
export function isZipContent(base64Content: string): boolean {
  // ZIP magic bytes in base64: "UEsD" corresponds to 0x50 0x4B 0x03 0x04
  return base64Content.startsWith('UEsD')
}

export interface WipeProjectsParams {
  confirmPassword: string
  confirmText: string
  totpCode?: string
  isRecoveryCode?: boolean
}

export interface WipeProjectsResult {
  success: boolean
  message: string
  counts: {
    projects: number
    tickets: number
    sprints: number
    labels: number
    comments: number
    attachments: number
  }
}

/**
 * Wipe all projects while keeping user accounts
 */
export function useWipeProjects() {
  return useMutation({
    mutationFn: async (params: WipeProjectsParams): Promise<WipeProjectsResult> => {
      if (isDemoMode()) {
        showToast.info('Project wipe is disabled in demo mode')
        throw new Error('Demo mode')
      }

      const res = await apiFetch('/api/admin/database/wipe-projects', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(params),
      })

      if (!res.ok) {
        const error = await res.json()
        throw new Error(error.error || 'Failed to wipe projects')
      }

      return res.json()
    },
    onError: (err) => {
      if (err.message !== 'Demo mode') {
        showToast.error(err.message)
      }
    },
  })
}

export interface WipeDatabaseParams {
  currentPassword: string
  username: string
  password: string
  confirmText: string
  totpCode?: string
  isRecoveryCode?: boolean
}

/**
 * Wipe the database and create a fresh admin user
 */
export function useWipeDatabase() {
  return useMutation({
    mutationFn: async (params: WipeDatabaseParams) => {
      if (isDemoMode()) {
        showToast.info('Database wipe is disabled in demo mode')
        throw new Error('Demo mode')
      }

      const res = await apiFetch('/api/admin/database/wipe', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(params),
      })

      if (!res.ok) {
        const error = await res.json()
        throw new Error(error.error || 'Failed to wipe database')
      }

      return res.json()
    },
    onSuccess: () => {
      showToast.success('Database wiped successfully. Redirecting to login...')
      // Sign out to clear the session cookie, then redirect to login
      setTimeout(() => {
        signOut({ redirect: false }).then(() => {
          window.location.href = withBasePath('/login')
        })
      }, 1500)
    },
    onError: (err) => {
      if (err.message !== 'Demo mode') {
        showToast.error(err.message)
      }
    },
  })
}
