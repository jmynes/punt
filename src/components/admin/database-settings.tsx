'use client'

import {
  AlertTriangle,
  Archive,
  Check,
  Download,
  Eye,
  EyeOff,
  FolderX,
  HardDrive,
  History,
  Info,
  Lock,
  MessageSquare,
  Paperclip,
  Trash2,
  Upload,
} from 'lucide-react'
import { useCallback, useMemo, useRef, useState } from 'react'
import { Accordion } from '@/components/ui/accordion'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  checkIfExportEncrypted,
  fileToBase64,
  isZipContent,
  useDatabaseStats,
  useExportEstimate,
} from '@/hooks/queries/use-database-backup'
import { estimatedExportSize } from '@/lib/export-estimate'
import { DatabaseExportDialog } from './database-export-dialog'
import { DatabaseImportDialog } from './database-import-dialog'
import { DatabaseWipeDialog } from './database-wipe-dialog'
import { DatabaseWipeProjectsDialog } from './database-wipe-projects-dialog'

function PasswordStrengthIndicator({ password }: { password: string }) {
  if (!password) return null

  const getStrength = (pwd: string): { level: number; label: string; color: string } => {
    let score = 0
    if (pwd.length >= 8) score++
    if (pwd.length >= 12) score++
    if (pwd.length >= 16) score++
    if (/[A-Z]/.test(pwd)) score++
    if (/[a-z]/.test(pwd)) score++
    if (/[0-9]/.test(pwd)) score++
    if (/[^A-Za-z0-9]/.test(pwd)) score++

    if (score <= 2) return { level: 1, label: 'Weak', color: 'bg-red-500' }
    if (score <= 4) return { level: 2, label: 'Fair', color: 'bg-yellow-500' }
    if (score <= 5) return { level: 3, label: 'Good', color: 'bg-blue-500' }
    return { level: 4, label: 'Strong', color: 'bg-green-500' }
  }

  const { level, label, color } = getStrength(password)

  return (
    <div className="space-y-1">
      <div className="flex gap-1">
        {[1, 2, 3, 4].map((i) => (
          <div
            key={i}
            className={`h-1 flex-1 rounded-full transition-colors ${
              i <= level ? color : 'bg-zinc-700'
            }`}
          />
        ))}
      </div>
      <p className="text-xs text-zinc-400">{label}</p>
    </div>
  )
}

/**
 * Format bytes into a human-readable size string
 */
function formatSize(bytes: number): string {
  if (bytes === 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

export function DatabaseSettings() {
  const { data: stats } = useDatabaseStats()
  const { data: estimate } = useExportEstimate()
  const usersWithTotp = stats?.usersWithTotp ?? 0
  const totpRequiresPassword = usersWithTotp > 0

  const [exportPassword, setExportPassword] = useState('')
  const [confirmExportPassword, setConfirmExportPassword] = useState('')
  const [showExportPassword, setShowExportPassword] = useState(false)
  // Encryption is the default; a plain export has to be chosen
  const [exportUnencrypted, setExportUnencrypted] = useState(false)
  const [includeAttachments, setIncludeAttachments] = useState(true)
  const [includeComments, setIncludeComments] = useState(true)
  const [includeActivities, setIncludeActivities] = useState(true)
  const [excludeProjectIds, setExcludeProjectIds] = useState<Set<string>>(new Set())
  const [importFile, setImportFile] = useState<File | null>(null)
  const [importFileBase64, setImportFileBase64] = useState<string | null>(null)
  const [isZip, setIsZip] = useState(false)
  const [isEncrypted, setIsEncrypted] = useState(false)
  const [showExportDialog, setShowExportDialog] = useState(false)
  const [showImportDialog, setShowImportDialog] = useState(false)
  const [showWipeProjectsDialog, setShowWipeProjectsDialog] = useState(false)
  const [showWipeDialog, setShowWipeDialog] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const handleExportClick = () => {
    setShowExportDialog(true)
  }

  const handleExportComplete = () => {
    setExportPassword('')
    setConfirmExportPassword('')
    setExportUnencrypted(false)
    setIncludeAttachments(true)
    setIncludeComments(true)
    setIncludeActivities(true)
    setExcludeProjectIds(new Set())
  }

  const handleFileSelect = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return

    setImportFile(file)

    // Read file as base64
    const base64 = await fileToBase64(file)
    setImportFileBase64(base64)

    // Check file type
    const isZipFile = isZipContent(base64)
    setIsZip(isZipFile)

    // For JSON files, check if encrypted
    if (!isZipFile) {
      try {
        const text = atob(base64)
        setIsEncrypted(checkIfExportEncrypted(text))
      } catch {
        setIsEncrypted(false)
      }
    } else {
      // For ZIP files, encryption status will be detected during parsing
      setIsEncrypted(false)
    }
  }, [])

  const handleImportClick = () => {
    if (!importFileBase64) return
    setShowImportDialog(true)
  }

  const handleImportComplete = () => {
    setShowImportDialog(false)
    setImportFile(null)
    setImportFileBase64(null)
    setIsZip(false)
    setIsEncrypted(false)
    if (fileInputRef.current) {
      fileInputRef.current.value = ''
    }
  }

  const clearImportFile = () => {
    setImportFile(null)
    setImportFileBase64(null)
    setIsZip(false)
    setIsEncrypted(false)
    if (fileInputRef.current) {
      fileInputRef.current.value = ''
    }
  }

  const toggleProjectExclusion = useCallback((projectId: string) => {
    setExcludeProjectIds((prev) => {
      const next = new Set(prev)
      if (next.has(projectId)) {
        next.delete(projectId)
      } else {
        next.add(projectId)
      }
      return next
    })
  }, [])

  const includeFiles = includeAttachments

  // Calculate estimated export size
  const estimatedSize = useMemo(
    () =>
      estimatedExportSize(estimate, {
        includeAttachments,
        includeComments,
        includeActivities,
        excludeProjectIds,
      }),
    [estimate, includeAttachments, includeComments, includeActivities, excludeProjectIds],
  )

  const totalProjects = estimate?.projects.length ?? 0
  const allProjectsExcluded = totalProjects > 0 && excludeProjectIds.size >= totalProjects

  // The server refuses a plain export when accounts have 2FA, so the choice
  // is not offered then
  const plainExport = exportUnencrypted && !totpRequiresPassword
  const exportBlocked =
    (!plainExport && (!exportPassword || confirmExportPassword !== exportPassword)) ||
    allProjectsExcluded

  const handlePlainExportChange = (checked: boolean) => {
    setExportUnencrypted(checked)
    // A password typed before is not kept around for an export that does not use it
    setExportPassword('')
    setConfirmExportPassword('')
  }

  // Check if any advanced option differs from default
  const hasCustomOptions =
    !includeAttachments || !includeComments || !includeActivities || excludeProjectIds.size > 0

  return (
    <div className="space-y-6">
      {/* Export Section */}
      <Card className="border-zinc-800 bg-zinc-900/50">
        <CardHeader>
          <CardTitle className="text-zinc-100 flex items-center gap-2">
            <Download className="h-5 w-5" />
            Export Database
            {estimate && (
              <span className="ml-auto text-xs font-normal text-zinc-500 flex items-center gap-1.5">
                <HardDrive className="h-3 w-3" />~{formatSize(estimatedSize)}
              </span>
            )}
          </CardTitle>
          <CardDescription className="text-zinc-400">
            Download a complete backup of your database.
            {includeFiles
              ? ' Export will be a ZIP file containing data and files.'
              : ' Export will be a ZIP file containing data and profile pictures.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (!exportBlocked) handleExportClick()
            }}
            className="space-y-5"
          >
            <Accordion
              title={
                hasCustomOptions
                  ? `Advanced Options (${[
                      !includeAttachments && 'no attachments',
                      !includeComments && 'no comments',
                      !includeActivities && 'no activity',
                      excludeProjectIds.size > 0 &&
                        `${excludeProjectIds.size} project${excludeProjectIds.size !== 1 ? 's' : ''} excluded`,
                    ]
                      .filter(Boolean)
                      .join(', ')})`
                  : 'Advanced Options'
              }
              className="border-zinc-700/50"
            >
              {/* Data Toggles */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-medium uppercase tracking-wider text-zinc-500">
                    Include in Export
                  </h4>
                  <button
                    type="button"
                    onClick={() => {
                      const allSelected = includeAttachments && includeComments && includeActivities
                      setIncludeAttachments(!allSelected)
                      setIncludeComments(!allSelected)
                      setIncludeActivities(!allSelected)
                    }}
                    className="text-xs text-amber-500 hover:text-amber-400"
                  >
                    {includeAttachments && includeComments && includeActivities
                      ? 'Deselect All'
                      : 'Select All'}
                  </button>
                </div>
                <div className="grid gap-2">
                  {[
                    {
                      id: 'attachments',
                      icon: Paperclip,
                      label: 'Attachments and embedded images',
                      checked: includeAttachments,
                      onChange: setIncludeAttachments,
                    },
                    {
                      id: 'comments',
                      icon: MessageSquare,
                      label: 'Comment history',
                      checked: includeComments,
                      onChange: setIncludeComments,
                    },
                    {
                      id: 'activities',
                      icon: History,
                      label: 'Activity history',
                      checked: includeActivities,
                      onChange: setIncludeActivities,
                    },
                  ].map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => item.onChange(!item.checked)}
                      className={`flex items-center gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                        item.checked
                          ? 'border-amber-600/40 bg-amber-950/20'
                          : 'border-zinc-700/50 bg-zinc-800/30 opacity-60'
                      }`}
                    >
                      <div
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${
                          item.checked
                            ? 'border-amber-600 bg-amber-600'
                            : 'border-zinc-600 bg-transparent'
                        }`}
                      >
                        {item.checked && <Check className="h-3 w-3 text-white" />}
                      </div>
                      <item.icon className="h-4 w-4 shrink-0 text-zinc-400" />
                      <span className="flex-1 text-sm text-zinc-200">{item.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Project Selection */}
              {estimate && estimate.projects.length > 0 && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-medium uppercase tracking-wider text-zinc-500">
                      Projects
                    </h4>
                    <button
                      type="button"
                      onClick={() => {
                        if (excludeProjectIds.size === 0) {
                          setExcludeProjectIds(new Set(estimate.projects.map((p) => p.id)))
                        } else {
                          setExcludeProjectIds(new Set())
                        }
                      }}
                      className="text-xs text-amber-500 hover:text-amber-400"
                    >
                      {excludeProjectIds.size === 0 ? 'Deselect All' : 'Select All'}
                    </button>
                  </div>
                  <div className="grid gap-2 max-h-48 overflow-y-auto pr-1">
                    {estimate.projects.map((project) => {
                      const isIncluded = !excludeProjectIds.has(project.id)
                      const projectSize = estimatedExportSize(
                        {
                          ...estimate,
                          projects: [project],
                          global: {
                            ...estimate.global,
                            estimatedBytes: 0,
                            avatarSizeBytes: 0,
                            unassignedFileSizeBytes: 0,
                            logoSizeBytes: 0,
                          },
                        },
                        {
                          includeAttachments,
                          includeComments,
                          includeActivities,
                          excludeProjectIds: new Set(),
                        },
                      )

                      return (
                        <button
                          key={project.id}
                          type="button"
                          onClick={() => toggleProjectExclusion(project.id)}
                          className={`flex items-center gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                            isIncluded
                              ? 'border-amber-600/40 bg-amber-950/20'
                              : 'border-zinc-700/50 bg-zinc-800/30 opacity-60'
                          }`}
                        >
                          <div
                            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${
                              isIncluded
                                ? 'border-amber-600 bg-amber-600'
                                : 'border-zinc-600 bg-transparent'
                            }`}
                          >
                            {isIncluded && <Check className="h-3 w-3 text-white" />}
                          </div>
                          <span
                            className="h-3 w-3 rounded-sm shrink-0"
                            style={{ backgroundColor: project.color }}
                          />
                          <span className="flex-1 truncate text-sm text-zinc-200">
                            {project.key} &mdash; {project.name}
                          </span>
                          <span className="text-xs tabular-nums text-zinc-500 shrink-0">
                            {project.ticketCount} ticket{project.ticketCount !== 1 ? 's' : ''}
                            {projectSize > 0 && ` / ${formatSize(projectSize)}`}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                  {allProjectsExcluded && (
                    <p className="text-xs text-red-400">
                      At least one project must be selected for export.
                    </p>
                  )}
                </div>
              )}
            </Accordion>

            {/* Encryption */}
            <div className="space-y-3">
              <h4 className="text-xs font-medium uppercase tracking-wider text-zinc-500">
                Encryption
              </h4>
              <div
                data-testid="export-contents-warning"
                className="flex items-start gap-2 p-3 bg-amber-900/20 border border-amber-800/50 rounded-lg"
              >
                <AlertTriangle className="h-4 w-4 text-amber-400 flex-shrink-0 mt-0.5" />
                <p className="text-xs text-amber-400">
                  A backup contains every account&apos;s password hash and email address, and the
                  API keys, webhook secrets and 2FA data stored in PUNT. Keep the file as safe as a
                  password, encrypted or not.
                </p>
              </div>
              {totpRequiresPassword && (
                <div className="flex items-start gap-2 p-3 bg-zinc-800/50 border border-zinc-700/50 rounded-lg">
                  <Info className="h-4 w-4 text-zinc-400 flex-shrink-0 mt-0.5" />
                  <p className="text-xs text-zinc-400">
                    {usersWithTotp} user{usersWithTotp !== 1 ? 's' : ''} ha
                    {usersWithTotp !== 1 ? 've' : 's'} 2FA enabled, so the backup cannot be exported
                    without a password: it is what keeps the 2FA secrets usable on another server.
                  </p>
                </div>
              )}
              {!plainExport && (
                <>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="exportPassword" className="text-xs text-zinc-400">
                        Password
                      </Label>
                      <div className="relative">
                        <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
                        <Input
                          id="exportPassword"
                          type="text"
                          required
                          value={exportPassword}
                          onChange={(e) => setExportPassword(e.target.value)}
                          placeholder="Encryption password"
                          className={`bg-zinc-800 border-zinc-700 text-zinc-100 pl-10 pr-10 ${!showExportPassword ? 'password-mask' : ''}`}
                        />
                        <button
                          type="button"
                          aria-label={showExportPassword ? 'Hide password' : 'Show password'}
                          onClick={() => setShowExportPassword(!showExportPassword)}
                          className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-300"
                        >
                          {showExportPassword ? (
                            <EyeOff className="h-4 w-4" />
                          ) : (
                            <Eye className="h-4 w-4" />
                          )}
                        </button>
                      </div>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="confirmExportPassword" className="text-xs text-zinc-400">
                        Confirm Password
                      </Label>
                      <div className="relative">
                        <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
                        <Input
                          id="confirmExportPassword"
                          type="text"
                          required
                          value={confirmExportPassword}
                          onChange={(e) => setConfirmExportPassword(e.target.value)}
                          placeholder="Re-enter password"
                          className={`bg-zinc-800 border-zinc-700 text-zinc-100 pl-10 pr-10 ${!showExportPassword ? 'password-mask' : ''} ${
                            confirmExportPassword && confirmExportPassword !== exportPassword
                              ? 'border-red-500'
                              : ''
                          }`}
                        />
                        <button
                          type="button"
                          aria-label={showExportPassword ? 'Hide password' : 'Show password'}
                          onClick={() => setShowExportPassword(!showExportPassword)}
                          className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-300"
                        >
                          {showExportPassword ? (
                            <EyeOff className="h-4 w-4" />
                          ) : (
                            <Eye className="h-4 w-4" />
                          )}
                        </button>
                      </div>
                    </div>
                  </div>
                  <PasswordStrengthIndicator password={exportPassword} />
                  {confirmExportPassword && confirmExportPassword !== exportPassword && (
                    <p className="text-xs text-red-400">Passwords do not match.</p>
                  )}
                  <p className="text-xs text-amber-500">
                    Remember this password. You will need it to restore the backup.
                  </p>
                  <p data-testid="export-files-note" className="text-xs text-zinc-500">
                    The password encrypts the data: accounts, projects, tickets and settings. The
                    files (attachments, embedded images, profile pictures and the logo) are stored
                    in the ZIP as they are.
                  </p>
                </>
              )}
              {!totpRequiresPassword && (
                <div className="space-y-2">
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id="exportUnencrypted"
                      className="border-zinc-500 data-[state=checked]:border-amber-500 data-[state=checked]:bg-amber-600"
                      checked={exportUnencrypted}
                      onCheckedChange={(checked) => handlePlainExportChange(checked === true)}
                    />
                    <Label htmlFor="exportUnencrypted" className="text-sm text-zinc-300">
                      Export without encryption
                    </Label>
                  </div>
                  {plainExport && (
                    <p data-testid="export-plain-warning" className="text-xs text-red-400">
                      Without a password, anyone who has the file can read everything in it,
                      password hashes and API keys included.
                    </p>
                  )}
                </div>
              )}
            </div>

            <Button
              type="submit"
              disabled={exportBlocked}
              variant="primary"
              className="w-full sm:w-auto"
            >
              <Download className="h-4 w-4" />
              Export Database
            </Button>
          </form>
        </CardContent>
      </Card>

      {/* Import Section */}
      <Card className="border-zinc-800 bg-zinc-900/50">
        <CardHeader>
          <CardTitle className="text-zinc-100 flex items-center gap-2">
            <Upload className="h-5 w-5" />
            Import Database
          </CardTitle>
          <CardDescription className="text-zinc-400">
            Restore from a backup file (.json or .zip). This will replace all existing data.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Warning Banner */}
          <div className="flex items-start gap-3 p-4 bg-red-900/20 border border-red-800 rounded-lg">
            <AlertTriangle className="h-5 w-5 text-red-400 flex-shrink-0 mt-0.5" />
            <div className="text-sm">
              <p className="font-medium text-red-400">Warning: Data Loss</p>
              <p className="text-red-300/80 mt-1">
                Importing a backup will permanently delete all existing data including users,
                projects, tickets, and settings. This action cannot be undone.
              </p>
            </div>
          </div>

          {/* File Upload */}
          <div className="space-y-2">
            <Label htmlFor="importFile" className="text-zinc-300">
              Backup File
            </Label>
            <div className="flex gap-2">
              <Input
                id="importFile"
                type="file"
                accept=".json,.zip"
                ref={fileInputRef}
                onChange={handleFileSelect}
                className="bg-zinc-800 border-zinc-700 text-zinc-100 file:bg-zinc-700 file:text-zinc-200 file:border-0 file:mr-4 file:py-1 file:px-3 file:rounded"
              />
              {importFile && (
                <Button variant="outline" size="sm" onClick={clearImportFile}>
                  Clear
                </Button>
              )}
            </div>
            {importFile && (
              <div className="flex items-center gap-2 text-sm text-zinc-400">
                <span>{importFile.name}</span>
                {isZip && (
                  <span className="flex items-center gap-1 text-blue-400">
                    <Archive className="h-3 w-3" />
                    ZIP Archive
                  </span>
                )}
                {isEncrypted && (
                  <span className="flex items-center gap-1 text-amber-500">
                    <Lock className="h-3 w-3" />
                    Encrypted
                  </span>
                )}
              </div>
            )}
          </div>

          <Button
            onClick={handleImportClick}
            disabled={!importFileBase64}
            variant="destructive"
            className="w-full sm:w-auto"
          >
            <Upload className="h-4 w-4" />
            Import Database
          </Button>
        </CardContent>
      </Card>

      {/* Wipe Projects Section */}
      <Card className="border-amber-900/50 bg-zinc-900/50">
        <CardHeader>
          <CardTitle className="text-zinc-100 flex items-center gap-2">
            <FolderX className="h-5 w-5 text-amber-400" />
            Wipe All Projects
          </CardTitle>
          <CardDescription className="text-zinc-400">
            Delete all projects, tickets, and sprints while keeping user accounts.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Warning Banner */}
          <div className="flex items-start gap-3 p-4 bg-amber-900/20 border border-amber-800 rounded-lg">
            <AlertTriangle className="h-5 w-5 text-amber-400 flex-shrink-0 mt-0.5" />
            <div className="text-sm">
              <p className="font-medium text-amber-400">Warning</p>
              <p className="text-amber-300/80 mt-1">
                This will delete all projects, tickets, sprints, labels, and related data. User
                accounts and system settings will be preserved.
              </p>
            </div>
          </div>

          <Button
            onClick={() => setShowWipeProjectsDialog(true)}
            variant="destructive"
            className="w-full sm:w-auto bg-amber-600 hover:bg-amber-700"
          >
            <FolderX className="h-4 w-4" />
            Wipe All Projects
          </Button>
        </CardContent>
      </Card>

      {/* Wipe Database Section */}
      <Card className="border-red-900/50 bg-zinc-900/50">
        <CardHeader>
          <CardTitle className="text-zinc-100 flex items-center gap-2">
            <Trash2 className="h-5 w-5 text-red-400" />
            Wipe Entire Database
          </CardTitle>
          <CardDescription className="text-zinc-400">
            Delete all data and start fresh with a new admin account.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Warning Banner */}
          <div className="flex items-start gap-3 p-4 bg-red-900/20 border border-red-800 rounded-lg">
            <AlertTriangle className="h-5 w-5 text-red-400 flex-shrink-0 mt-0.5" />
            <div className="text-sm">
              <p className="font-medium text-red-400">Danger Zone</p>
              <p className="text-red-300/80 mt-1">
                This will permanently delete all users, projects, tickets, and settings. Make sure
                you have exported a backup first if you need to preserve any data.
              </p>
            </div>
          </div>

          <Button
            onClick={() => setShowWipeDialog(true)}
            variant="destructive"
            className="w-full sm:w-auto"
          >
            <Trash2 className="h-4 w-4" />
            Wipe Entire Database
          </Button>
        </CardContent>
      </Card>

      {/* Export Dialog */}
      <DatabaseExportDialog
        open={showExportDialog}
        onOpenChange={setShowExportDialog}
        exportOptions={{
          password: plainExport ? undefined : exportPassword || undefined,
          includeAttachments,
          includeAvatars: true,
          includeComments,
          includeActivities,
          excludeProjectIds: excludeProjectIds.size > 0 ? [...excludeProjectIds] : undefined,
        }}
        onComplete={handleExportComplete}
        usersWithTotp={usersWithTotp}
        excludedProjectCount={excludeProjectIds.size}
      />

      {/* Import Dialog */}
      {showImportDialog && importFileBase64 && (
        <DatabaseImportDialog
          open={showImportDialog}
          onOpenChange={setShowImportDialog}
          fileContent={importFileBase64}
          isZip={isZip}
          isEncrypted={isEncrypted}
          onComplete={handleImportComplete}
        />
      )}

      {/* Wipe Projects Dialog */}
      <DatabaseWipeProjectsDialog
        open={showWipeProjectsDialog}
        onOpenChange={setShowWipeProjectsDialog}
      />

      {/* Wipe Database Dialog */}
      <DatabaseWipeDialog open={showWipeDialog} onOpenChange={setShowWipeDialog} />
    </div>
  )
}
