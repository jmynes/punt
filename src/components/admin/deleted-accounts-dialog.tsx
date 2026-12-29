'use client'

import { useQueryClient } from '@tanstack/react-query'
import { Eraser, UserX } from 'lucide-react'
import { useState } from 'react'
import { ReauthDialog } from '@/components/profile/reauth-dialog'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { useDeletedUserRecords } from '@/hooks/queries/use-deleted-users'
import { apiFetch } from '@/lib/base-path'
import type { DeletedUserRecord } from '@/lib/deleted-user-label'
import { showToast } from '@/lib/toast'

const day = (iso: string) => new Date(iso).toLocaleDateString()

/**
 * Admin > Users > Deleted accounts: who used to have an account here. Read
 * only, with one action: erasing a record, for a privacy request. There is no
 * restore: the account itself is gone.
 */
export function DeletedAccountsDialog() {
  const [open, setOpen] = useState(false)
  const [erasing, setErasing] = useState<DeletedUserRecord | null>(null)
  const queryClient = useQueryClient()
  const { data: records, isLoading, isError } = useDeletedUserRecords()

  const eraseRecord = async (
    record: DeletedUserRecord,
    password: string,
    totpCode?: string,
    isRecoveryCode?: boolean,
  ) => {
    const res = await apiFetch(`/api/admin/deleted-users/${encodeURIComponent(record.id)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmPassword: password, totpCode, isRecoveryCode }),
    })
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      throw new Error(data.error || 'Failed to erase the record')
    }
    showToast.success(`Erased the record of ${record.name}`)
    // The name is gone from every comment and activity entry that showed it
    await queryClient.invalidateQueries()
  }

  return (
    <>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild>
          <Button variant="outline" className="border-zinc-700 text-zinc-300 hover:bg-zinc-800">
            <UserX className="h-4 w-4 mr-2" />
            Deleted accounts
          </Button>
        </DialogTrigger>
        <DialogContent className="bg-zinc-950 border-zinc-800 sm:max-w-5xl">
          <DialogHeader>
            <DialogTitle className="text-zinc-100">Deleted Accounts</DialogTitle>
            <DialogDescription className="text-zinc-500">
              Accounts that were deleted. Their comments and ticket history stay, under the name
              they had. Only administrators see the username and email address kept here. Erasing a
              record removes them and the name: what the user wrote is then labelled "Deleted user".
            </DialogDescription>
          </DialogHeader>

          {isLoading ? (
            <p className="py-6 text-center text-sm text-zinc-500">Loading...</p>
          ) : isError ? (
            <p className="py-6 text-center text-sm text-red-400">
              Could not load the deleted accounts.
            </p>
          ) : !records || records.length === 0 ? (
            <p className="py-6 text-center text-sm text-zinc-500">No deleted accounts.</p>
          ) : (
            <div className="max-h-[60vh] overflow-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs uppercase text-zinc-500 whitespace-nowrap">
                  <tr>
                    <th className="py-2 pr-3 font-medium">Name</th>
                    <th className="py-2 pr-3 font-medium">Username</th>
                    <th className="py-2 pr-3 font-medium">Email</th>
                    <th className="py-2 pr-3 font-medium">Joined</th>
                    <th className="py-2 pr-3 font-medium">Deleted</th>
                    <th className="py-2 pr-3 font-medium">Deleted by</th>
                    <th className="py-2 font-medium">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800 text-zinc-300">
                  {records.map((record) => (
                    <tr key={record.id} data-deleted-account={record.username}>
                      <td className="py-2 pr-3 text-zinc-100">{record.name}</td>
                      <td className="py-2 pr-3">@{record.username}</td>
                      <td className="py-2 pr-3">{record.email ?? '-'}</td>
                      <td className="py-2 pr-3 whitespace-nowrap">{day(record.joinedAt)}</td>
                      <td className="py-2 pr-3 whitespace-nowrap">{day(record.deletedAt)}</td>
                      <td className="py-2 pr-3">{record.deletedByName ?? 'The user'}</td>
                      <td className="py-2 text-right whitespace-nowrap">
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-red-400 hover:text-red-300 hover:bg-red-950/40"
                          onClick={() => setErasing(record)}
                        >
                          <Eraser className="h-3.5 w-3.5 mr-1.5" />
                          Erase record
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <ReauthDialog
        open={!!erasing}
        onOpenChange={(isOpen) => {
          if (!isOpen) setErasing(null)
        }}
        title="Erase Deleted Account Record"
        description={
          erasing
            ? `This removes the name, username and email address kept for ${erasing.name} (@${erasing.username}). Their comments and history stay, labelled "Deleted user". This cannot be undone.`
            : ''
        }
        actionLabel="Erase Record"
        actionVariant="destructive"
        onConfirm={async (password, totpCode, isRecoveryCode) => {
          if (erasing) await eraseRecord(erasing, password, totpCode, isRecoveryCode)
        }}
      />
    </>
  )
}
