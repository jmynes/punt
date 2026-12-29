'use client'

import { UserX } from 'lucide-react'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useDeletedUserRecord } from '@/hooks/queries/use-deleted-users'
import {
  DELETED_USER_LABEL,
  type DeletedUserRecord,
  deletedUserText,
} from '@/lib/deleted-user-label'
import { cn } from '@/lib/utils'

/** A deleted user as the API returns one: `name` is null once the record was erased. */
export interface DeletedUserInfo {
  id?: string | null
  name: string | null
}

/**
 * The tooltip of a deleted user. Everybody sees "Deleted user"; a system
 * administrator (the only one who has the record) also sees who it was.
 */
export function deletedUserTooltip(record?: DeletedUserRecord | null): string {
  if (!record) return DELETED_USER_LABEL
  return [
    DELETED_USER_LABEL,
    `@${record.username}`,
    record.email,
    `deleted ${new Date(record.deletedAt).toLocaleDateString()}`,
  ]
    .filter(Boolean)
    .join(' · ')
}

interface DeletedUserAvatarProps {
  user: DeletedUserInfo
  /** Size and text classes, as for the avatar of a user (`h-6 w-6`, ...). */
  className?: string
}

/**
 * The avatar of a deleted user: the same circle a user has, with a crossed-out
 * person on a muted background instead of initials or a picture.
 */
export function DeletedUserAvatar({ user, className }: DeletedUserAvatarProps) {
  const record = useDeletedUserRecord(user.id)
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Avatar
          role="img"
          aria-label={deletedUserText(user)}
          data-deleted-user-avatar=""
          className={cn('h-6 w-6', className)}
        >
          <AvatarFallback className="bg-zinc-800 text-zinc-500">
            <UserX className="h-[55%] w-[55%]" aria-hidden="true" />
          </AvatarFallback>
        </Avatar>
      </TooltipTrigger>
      <TooltipContent>{deletedUserTooltip(record)}</TooltipContent>
    </Tooltip>
  )
}

interface DeletedUserNameProps {
  user: DeletedUserInfo
  className?: string
}

/**
 * The name of a deleted user wherever a person is shown: the name they had,
 * muted, italic and with a dotted underline, never a link. Hovering or
 * focusing it says "Deleted user" (for an administrator: also the username,
 * email address and date). Without a name (the record was erased) it reads
 * "Deleted user".
 *
 * Use `deletedUserText()` where there is no styling.
 */
export function DeletedUserName({ user, className }: DeletedUserNameProps) {
  const record = useDeletedUserRecord(user.id)
  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        aria-label={user.name ? `${user.name}, deleted user` : DELETED_USER_LABEL}
        data-deleted-user=""
        className={cn(
          'cursor-default italic text-zinc-500 underline decoration-dotted underline-offset-2',
          'rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500',
          className,
        )}
      >
        {user.name ?? DELETED_USER_LABEL}
      </TooltipTrigger>
      <TooltipContent>{deletedUserTooltip(record)}</TooltipContent>
    </Tooltip>
  )
}
