import { Bot } from 'lucide-react'
import { cn } from '@/lib/utils'

interface AgentViaProps {
  /** The agent that performed the action. Renders nothing when absent. */
  agent: { name: string } | null | undefined
  /** Owner's name, shown when only a snapshot of a revoked agent is available. */
  ownerName?: string
  className?: string
}

/**
 * Inline "via <agent>" marker shown next to a user's name when an action was
 * performed by their agent (through an MCP API key) rather than by hand.
 */
export function AgentVia({ agent, ownerName, className }: AgentViaProps) {
  if (!agent) return null
  return (
    <span
      className={cn('text-purple-400', className)}
      title={`Performed by the agent "${agent.name}" on this user's behalf`}
    >
      <Bot className="inline h-3.5 w-3.5 align-text-bottom" aria-hidden="true" /> via {agent.name}
      {ownerName && <span className="text-zinc-500"> ({ownerName}'s agent)</span>}
    </span>
  )
}
