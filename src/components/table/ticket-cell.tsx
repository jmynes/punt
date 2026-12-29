'use client'

import { format, isBefore, isToday } from 'date-fns'
import { Ban, CircleCheck, Eye, User } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { AgentIdenticon } from '@/components/common'
import { DeletedUserAvatar, DeletedUserName } from '@/components/common/deleted-user'
import { InlineCodeText } from '@/components/common/inline-code'
import { PriorityBadge } from '@/components/common/priority-badge'
import { ResolutionBadge } from '@/components/common/resolution-badge'
import { TypeBadge } from '@/components/common/type-badge'
import { CarryoverBadge } from '@/components/sprints/carryover-badge'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { getStatusIcon } from '@/lib/status-icons'
import { formatTicketKey } from '@/lib/ticket-format'
import { cn, getAvatarColor, getInitials } from '@/lib/utils'
import type { LinkType, Resolution } from '@/types'
import { INVERSE_LINK_TYPES } from '@/types'
import type { TicketCellProps } from './types'

/**
 * Renders a cell for a ticket based on the column configuration.
 * Pure component with no hooks - all data passed via props.
 */
export function TicketCell({ column, ticket, projectKey, getStatusName }: TicketCellProps) {
  switch (column.id) {
    case 'type':
      return <TypeBadge type={ticket.type} />

    case 'key':
      return (
        <span className="font-mono text-sm text-zinc-400">
          {formatTicketKey(projectKey, ticket)}
        </span>
      )

    case 'title':
      return <TitleCell ticket={ticket} />

    case 'status': {
      const statusName = getStatusName(ticket.columnId)
      const { icon: StatusIcon, color } = getStatusIcon(statusName)
      return (
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-sm text-zinc-300">
          <StatusIcon className={cn('h-3.5 w-3.5', color)} aria-hidden />
          {statusName}
        </span>
      )
    }

    case 'priority':
      return <PriorityBadge priority={ticket.priority} showLabel />

    case 'resolution':
      return ticket.resolution ? (
        <ResolutionBadge resolution={ticket.resolution as Resolution} />
      ) : (
        <span className="text-zinc-500">&mdash;</span>
      )

    case 'assignee':
      return ticket.assignee ? (
        <div className="flex items-center gap-2">
          <Avatar className="h-5 w-5">
            <AvatarImage src={ticket.assignee.avatar || undefined} />
            <AvatarFallback
              className="text-[10px] text-white font-medium"
              style={{
                backgroundColor:
                  ticket.assignee.avatarColor ||
                  getAvatarColor(ticket.assignee.id || ticket.assignee.name),
              }}
            >
              {getInitials(ticket.assignee.name)}
            </AvatarFallback>
          </Avatar>
          <span className="truncate text-sm">{ticket.assignee.name}</span>
        </div>
      ) : (
        <div className="flex items-center gap-2 text-zinc-500">
          <Avatar className="h-5 w-5">
            <AvatarFallback className="text-[10px] text-zinc-400 border border-dashed border-zinc-700 bg-transparent">
              <User className="h-3 w-3 text-zinc-500" />
            </AvatarFallback>
          </Avatar>
          <span className="truncate text-sm">Unassigned</span>
        </div>
      )

    case 'reporter':
      return (
        <div className="flex items-center gap-2">
          {ticket.creator ? (
            <>
              <Avatar className="h-5 w-5">
                <AvatarImage src={ticket.creator.avatar || undefined} />
                <AvatarFallback
                  className="text-[10px] text-white font-medium"
                  style={{
                    backgroundColor:
                      ticket.creator.avatarColor ||
                      getAvatarColor(ticket.creator.id || ticket.creator.name),
                  }}
                >
                  {getInitials(ticket.creator.name)}
                </AvatarFallback>
              </Avatar>
              <span className="truncate text-sm">{ticket.creator.name}</span>
            </>
          ) : ticket.deletedCreator ? (
            <>
              <DeletedUserAvatar user={ticket.deletedCreator} className="h-5 w-5" />
              <DeletedUserName user={ticket.deletedCreator} className="truncate text-sm" />
            </>
          ) : (
            <span className="truncate text-sm text-zinc-500">Unknown</span>
          )}
          {/* Show agent indicator - prefer live agent data, fall back to snapshot */}
          {(ticket.createdByAgent || ticket.createdByAgentName) && (
            <span
              title={
                ticket.createdByAgent
                  ? `via ${ticket.createdByAgent.name}`
                  : `via ${ticket.createdByAgentName}${ticket.createdByAgentOwnerName ? ` (${ticket.createdByAgentOwnerName}'s agent)` : ''}`
              }
            >
              <AgentIdenticon
                identifier={ticket.createdByAgentIdSnapshot ?? ticket.createdByAgentName ?? ''}
                size={16}
                className="shrink-0"
              />
            </span>
          )}
        </div>
      )

    case 'labels':
      return (
        <div className="flex flex-wrap gap-1">
          {ticket.labels.slice(0, 2).map((label) => (
            <Badge
              key={label.id}
              variant="outline"
              style={{
                borderColor: label.color,
                color: label.color,
              }}
              className="text-xs"
            >
              {label.name}
            </Badge>
          ))}
          {ticket.labels.length > 2 && (
            <Badge variant="outline" className="text-xs">
              +{ticket.labels.length - 2}
            </Badge>
          )}
        </div>
      )

    case 'sprint':
      return ticket.sprint ? (
        <Badge
          variant="outline"
          className={cn(
            ticket.sprint.status === 'active'
              ? 'border-green-600 bg-green-900/30 text-green-400'
              : 'border-zinc-600 bg-zinc-800/50 text-zinc-300',
          )}
        >
          {ticket.sprint.name}
        </Badge>
      ) : (
        <span className="text-zinc-500">—</span>
      )

    case 'storyPoints':
      return ticket.storyPoints !== null ? (
        <span className="text-sm font-mono text-zinc-300">{ticket.storyPoints}</span>
      ) : (
        <span className="text-zinc-500">—</span>
      )

    case 'estimate':
      return ticket.estimate ? (
        <span className="text-sm">{ticket.estimate}</span>
      ) : (
        <span className="text-zinc-500">—</span>
      )

    case 'dueDate': {
      if (!ticket.dueDate) return <span className="text-zinc-500">—</span>
      const isOverdue = isBefore(ticket.dueDate, new Date()) && !isToday(ticket.dueDate)
      const isDueToday = isToday(ticket.dueDate)
      return (
        <span
          className={cn(
            'text-sm',
            isOverdue && 'font-medium text-red-400',
            isDueToday && 'font-medium text-amber-400',
          )}
        >
          {format(ticket.dueDate, 'yyyy-MM-dd')}
        </span>
      )
    }

    case 'created':
      return <span className="text-sm text-zinc-400">{format(ticket.createdAt, 'yyyy-MM-dd')}</span>

    case 'updated':
      return <span className="text-sm text-zinc-400">{format(ticket.updatedAt, 'yyyy-MM-dd')}</span>

    case 'parent':
      return ticket.parentId ? (
        <span className="text-sm text-zinc-400">{ticket.parentId}</span>
      ) : (
        <span className="text-zinc-500">—</span>
      )

    case 'startDate': {
      if (!ticket.startDate) return <span className="text-zinc-500">—</span>
      return <span className="text-sm text-zinc-400">{format(ticket.startDate, 'yyyy-MM-dd')}</span>
    }

    case 'environment':
      return ticket.environment ? (
        <span className="text-sm">{ticket.environment}</span>
      ) : (
        <span className="text-zinc-500">—</span>
      )

    case 'affectedVersion':
      return ticket.affectedVersion ? (
        <span className="text-sm">{ticket.affectedVersion}</span>
      ) : (
        <span className="text-zinc-500">—</span>
      )

    case 'fixVersion':
      return ticket.fixVersion ? (
        <span className="text-sm">{ticket.fixVersion}</span>
      ) : (
        <span className="text-zinc-500">—</span>
      )

    case 'watchers':
      return ticket.watchers && ticket.watchers.length > 0 ? (
        <div className="flex items-center gap-1.5">
          <div className="flex -space-x-1.5">
            {ticket.watchers.slice(0, 3).map((watcher) => (
              <Avatar key={watcher.id} className="h-5 w-5 ring-1 ring-zinc-900">
                <AvatarImage src={watcher.avatar || undefined} />
                <AvatarFallback
                  className="text-[10px] text-white font-medium"
                  style={{
                    backgroundColor:
                      watcher.avatarColor || getAvatarColor(watcher.id || watcher.name),
                  }}
                >
                  {getInitials(watcher.name)}
                </AvatarFallback>
              </Avatar>
            ))}
          </div>
          {ticket.watchers.length > 3 && (
            <span className="text-xs text-zinc-400">+{ticket.watchers.length - 3}</span>
          )}
        </div>
      ) : (
        <div className="flex items-center gap-1 text-zinc-500">
          <Eye className="h-3.5 w-3.5" />
          <span className="text-sm">0</span>
        </div>
      )

    default:
      return null
  }
}

function TitleCell({ ticket }: { ticket: TicketCellProps['ticket'] }) {
  const titleRef = useRef<HTMLSpanElement>(null)
  const [isTruncated, setIsTruncated] = useState(false)

  useEffect(() => {
    const el = titleRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const check = () => setIsTruncated(el.scrollWidth > el.clientWidth)
    check()
    const observer = new ResizeObserver(check)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const isBlocked =
    ticket.links?.some((link) => {
      const displayType =
        link.direction === 'inward' ? INVERSE_LINK_TYPES[link.linkType as LinkType] : link.linkType
      return displayType === 'is_blocked_by' && !link.linkedTicket.resolution
    }) ?? false

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div className="flex items-center gap-2 min-w-0">
          {isBlocked && (
            <Badge variant="destructive" className="shrink-0 text-xs px-1.5 py-0">
              <Ban className="h-3 w-3 mr-0.5" />
              Blocked
            </Badge>
          )}
          <span ref={titleRef} className="truncate">
            <InlineCodeText text={ticket.title} className="font-medium" />
          </span>
          {ticket.isCarriedOver && (
            <CarryoverBadge
              count={ticket.carriedOverCount}
              fromSprintName={ticket.carriedFromSprint?.name}
              className="shrink-0"
            />
          )}
          {ticket._count &&
            ticket._count.subtasks > 0 &&
            (() => {
              const resolved = ticket.subtasks?.filter((s) => s.resolution != null).length ?? 0
              const total = ticket._count.subtasks
              const allDone = resolved === total
              return (
                <Badge
                  variant="outline"
                  className={cn(
                    'shrink-0 text-xs',
                    allDone && 'border-emerald-700 text-emerald-400 bg-emerald-950/30',
                  )}
                >
                  {allDone && <CircleCheck className="h-3 w-3 mr-0.5" />}
                  {resolved}/{total} subtasks
                </Badge>
              )
            })()}
        </div>
      </TooltipTrigger>
      {isTruncated && (
        <TooltipContent side="top" sideOffset={8}>
          {ticket.title}
        </TooltipContent>
      )}
    </Tooltip>
  )
}
