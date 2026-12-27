/**
 * Agent attribution for ticket activity and comments.
 *
 * When a request is authenticated with an agent's MCP API key, the write is
 * recorded against both the key's owner (accountability, permissions) and the
 * agent (who actually performed it). The agent is stored as plain snapshot
 * columns (`agentId`, `agentName`) because Agent rows are deleted when a key is
 * rotated or revoked and the history must survive that.
 */

import { db } from '@/lib/db'

/** The agent as returned by the API: `{ id, name }`, or null for manual actions. */
export interface AgentSummary {
  /** Agent ID at the time of the action. The agent may no longer exist. */
  id: string | null
  name: string
}

interface AgentColumns {
  agentId: string | null
  agentName: string | null
}

const FALLBACK_AGENT_NAME = 'Agent'

/**
 * Convert stored agent columns to the API shape.
 * Prefers the agent's current name (it may have been renamed) and falls back
 * to the name recorded at the time of the action.
 */
export function toAgentSummary(
  row: AgentColumns,
  liveNames?: ReadonlyMap<string, string>,
): AgentSummary | null {
  if (!row.agentId && !row.agentName) return null
  const liveName = row.agentId ? liveNames?.get(row.agentId) : undefined
  return { id: row.agentId, name: liveName ?? row.agentName ?? FALLBACK_AGENT_NAME }
}

/**
 * Look up the current names of the agents referenced by a set of rows.
 * Agents that no longer exist are simply absent from the result.
 */
export async function loadLiveAgentNames(
  rows: ReadonlyArray<{ agentId: string | null }>,
): Promise<Map<string, string>> {
  const ids = [...new Set(rows.map((r) => r.agentId).filter((id): id is string => !!id))]
  if (ids.length === 0) return new Map()
  const agents = await db.agent.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true },
  })
  return new Map(agents.map((a) => [a.id, a.name]))
}

/**
 * Replace the raw agent columns on a row with an `agent` summary.
 */
export function withAgentSummary<T extends AgentColumns>(
  row: T,
  liveNames?: ReadonlyMap<string, string>,
): Omit<T, 'agentId' | 'agentName'> & { agent: AgentSummary | null } {
  const { agentId, agentName, ...rest } = row
  return { ...rest, agent: toAgentSummary({ agentId, agentName }, liveNames) }
}
