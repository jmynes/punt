import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import {
  getMe,
  getUserProfile,
  listProjects,
  listUsers,
  type MeData,
  unwrapData,
} from '../api-client.js'
import { resolveApiUrl } from '../credentials.js'
import { errorResponse, escapeMarkdown, safeTableCell, textResponse } from '../utils.js'

interface Membership {
  project: { key: string; name: string }
  role: { name: string }
}

/**
 * The projects the key's user is a member of, with their role in each, as the
 * API reports them.
 *
 * For most keys that is the project list. A system admin's project list is
 * every project (with the role "admin" for all of them), so theirs comes from
 * their own profile, found through the account list only they can read.
 */
async function listMemberships(
  me: MeData,
): Promise<{ memberships: Membership[] } | { error: string }> {
  if (!me.isSystemAdmin) {
    const projects = await listProjects()
    if (projects.error) return { error: projects.error }
    return {
      memberships: (projects.data ?? []).map((project) => ({
        project: { key: project.key, name: project.name },
        role: { name: project.role ?? '-' },
      })),
    }
  }

  const users = await listUsers()
  if (users.error) return { error: users.error }
  const username = users.data?.find((user) => user.id === me.id)?.username
  if (!username) return { error: 'Could not find the account this API key belongs to' }

  const profile = await getUserProfile(username)
  if (profile.error) return { error: profile.error }
  return { memberships: profile.data?.projects ?? [] }
}

export function registerWhoamiTools(server: McpServer) {
  server.tool(
    'whoami',
    'Get the current authenticated user context (display name, username, email, admin status, project memberships, avatar)',
    {},
    async () => {
      // Fetch current user via the /api/me endpoint (uses MCP API key auth)
      const meResult = await getMe()
      if (meResult.error) {
        return errorResponse(meResult.error)
      }

      const me = unwrapData(meResult)

      const membershipsResult = await listMemberships(me)
      if ('error' in membershipsResult) {
        return errorResponse(membershipsResult.error)
      }
      const memberships = membershipsResult.memberships

      const lines: string[] = []
      lines.push(`# ${escapeMarkdown(me.name)}`)
      lines.push('')

      // Profile details
      lines.push(`**Email:** ${me.email ? escapeMarkdown(me.email) : '-'}  `)
      lines.push(`**System Admin:** ${me.isSystemAdmin ? 'Yes' : 'No'}  `)

      if (me.avatar) {
        const baseUrl = resolveApiUrl()
        const avatarUrl = me.avatar.startsWith('http') ? me.avatar : `${baseUrl}${me.avatar}`
        lines.push(`**Avatar:** ${avatarUrl}  `)
      }

      // Project memberships
      lines.push('')
      if (memberships.length === 0) {
        lines.push('**Projects:** None')
      } else {
        lines.push('## Project Memberships')
        lines.push('')
        lines.push('| Project | Key | Role |')
        lines.push('|---------|-----|------|')
        for (const m of memberships) {
          const name = safeTableCell(m.project.name, 30)
          const role = safeTableCell(m.role.name, 20)
          lines.push(`| ${name} | ${m.project.key} | ${role} |`)
        }
        lines.push('')
        lines.push(`Total: ${memberships.length} project(s)`)
      }

      return textResponse(lines.join('\n'))
    },
  )
}
