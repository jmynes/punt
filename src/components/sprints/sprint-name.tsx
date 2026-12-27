import { getSprintNumberLabel } from '@/lib/sprint-utils'
import { cn } from '@/lib/utils'

interface SprintNameProps {
  sprint: { name: string; number?: number | null }
  className?: string
}

/**
 * A sprint's name for use in headings, with its permanent number ("#12")
 * shown small and muted beside it when the name does not already say it.
 *
 * Renders inline so it inherits the heading's font; the name truncates on
 * narrow screens while the number stays visible.
 */
export function SprintName({ sprint, className }: SprintNameProps) {
  const numberLabel = getSprintNumberLabel(sprint)

  return (
    <span className={cn('inline-flex min-w-0 max-w-full items-baseline gap-1.5', className)}>
      <span className="truncate">{sprint.name}</span>
      {numberLabel && (
        <span
          role="note"
          aria-label={`Sprint number ${sprint.number}`}
          className="shrink-0 text-xs font-normal tabular-nums text-zinc-500"
        >
          {numberLabel}
        </span>
      )}
    </span>
  )
}
