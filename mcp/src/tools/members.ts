import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
  addMember as apiAddMember,
  removeMember as apiRemoveMember,
  updateMemberRole as apiUpdateMemberRole,
  getUserProfile,
  listMembers,
  listProjectRoles,
  listUsers,
  type MemberData,
  type RoleData,
} from '../api-client.js'
import { isSameName, matchByName } from '../resolve-name.js'
import { resolveUserAmong } from '../resolve-user.js'
import { errorResponse, escapeMarkdown, formatDate, safeTableCell, textResponse } from '../utils.js'

// Everything here goes through the API with the configured key, so the server
// decides what that key's user may see: email addresses and the list of every
// account are for system admins, and anyone else adds a person to a project
// by exact username or exact email address.

/**
 * Find one member of a project by display name, first or last name, username,
 * or (when the server sent them) email address. Exact matches first, then a
 * substring match.
 */
export function findMember(
  members: MemberData[],
  identifier: string,
): { member: MemberData; error?: never } | { member?: never; error: string } {
  const input = identifier.trim().toLowerCase()
  // As a part of a name, nothing would match everybody
  if (!input) return { error: `No member of the project matches "${identifier}"` }
  const fields = (m: MemberData) => {
    const name = m.user.name.toLowerCase()
    const parts = name.split(/\s+/)
    return {
      exact: [
        name,
        parts[0],
        parts[parts.length - 1],
        m.user.username?.toLowerCase(),
        m.user.email?.toLowerCase(),
      ],
      loose: [name, m.user.username?.toLowerCase(), m.user.email?.toLowerCase()],
    }
  }

  let matches = members.filter((m) => fields(m).exact.includes(input))
  if (matches.length === 0) {
    matches = members.filter((m) => fields(m).loose.some((value) => value?.includes(input)))
  }

  if (matches.length === 1) return { member: matches[0] }
  if (matches.length > 1) {
    const list = matches.map((m) => `- ${m.user.name} (username: ${m.user.username})`).join('\n')
    return { error: `Multiple members match "${identifier}". Please clarify:\n${list}` }
  }
  return { error: `No member of the project matches "${identifier}"` }
}

/**
 * The user id of the project member a ticket's assignee or reporter is named
 * by. A ticket can only be given to a member of its project, and every member
 * may read the member list, so this works for any key (the list of every
 * account is for system admins).
 */
export async function resolveMemberUserId(
  projectKey: string,
  identifier: string,
): Promise<{ userId: string; error?: never } | { userId?: never; error: string }> {
  const members = await listMembers(projectKey.toUpperCase())
  if (members.error) return { error: members.error }

  const found = findMember(members.data ?? [], identifier)
  if (found.error !== undefined) return { error: found.error }
  return { userId: found.member.userId }
}

/**
 * The role of this name, ignoring case; never by a part of the name. Of names
 * that differ only in case, the one written as given.
 */
function findRole(roles: RoleData[], name: string): RoleData | undefined {
  const match = matchByName(
    roles.filter((role) => isSameName(role.name, name)),
    name,
  )
  return match.kind === 'found' ? match.item : undefined
}

function roleNotFound(roles: RoleData[], name: string) {
  return errorResponse(`Role not found: ${name}. Available: ${roles.map((r) => r.name).join(', ')}`)
}

export function registerMemberTools(server: McpServer) {
  // list_members - List project members
  server.tool(
    'list_members',
    'List members of a project',
    {
      projectKey: z.string().describe('Project key (e.g., PUNT)'),
    },
    async ({ projectKey }) => {
      const upperKey = projectKey.toUpperCase()
      const result = await listMembers(upperKey)
      if (result.error) return errorResponse(result.error)
      const members = result.data ?? []

      // Email addresses come only with a system admin's key
      const withEmail = members.some((m) => m.user.email)

      const lines: string[] = []
      lines.push(`# Members of ${upperKey}`)
      lines.push('')

      if (members.length === 0) {
        lines.push('No members.')
      } else {
        lines.push(withEmail ? '| Name | Username | Email | Role |' : '| Name | Username | Role |')
        lines.push(withEmail ? '|------|----------|-------|------|' : '|------|----------|------|')
        for (const m of members) {
          // Escape user-controlled fields for safe table rendering
          const cells = [safeTableCell(m.user.name, 30), safeTableCell(m.user.username ?? '-', 25)]
          if (withEmail) cells.push(m.user.email ? safeTableCell(m.user.email, 40) : '-')
          cells.push(safeTableCell(m.role.name, 20))
          lines.push(`| ${cells.join(' | ')} |`)
        }
        lines.push('')
        lines.push(`Total: ${members.length} member(s)`)
      }

      return textResponse(lines.join('\n'))
    },
  )

  // add_member - Add a member to a project
  server.tool(
    'add_member',
    "Add a user to a project. Give the person's exact username or exact email address (with a system admin's key, a name also works).",
    {
      projectKey: z.string().describe('Project key'),
      userName: z
        .string()
        .describe(
          "The user's exact username or exact email address (system admins: name, username, or email)",
        ),
      role: z.string().default('Member').describe('Role name (e.g., Owner, Admin, Member)'),
    },
    async ({ projectKey, userName, role }) => {
      const upperKey = projectKey.toUpperCase()

      const roles = await listProjectRoles(upperKey)
      if (roles.error) return errorResponse(roles.error)
      const foundRole = findRole(roles.data ?? [], role)
      if (!foundRole) return roleNotFound(roles.data ?? [], role)

      // A system admin's key can read every account, so a name can be looked
      // up. Any other key names the person exactly and the server decides.
      const users = await listUsers()
      let named: { userId: string } | { identifier: string }
      if (users.error) {
        named = { identifier: userName.trim() }
      } else {
        const resolved = resolveUserAmong(users.data ?? [], userName)
        if (resolved.error) return resolved.error
        named = { userId: resolved.user.id }
      }

      // Use the API to add the member (enforces authorization)
      const result = await apiAddMember(upperKey, { ...named, roleId: foundRole.id })

      if (result.error) {
        return errorResponse(result.error)
      }

      // Escape user-controlled user and role names
      return textResponse(
        `Added **${escapeMarkdown(result.data?.user.name ?? userName)}** to ${upperKey} as ${escapeMarkdown(foundRole.name)}`,
      )
    },
  )

  // remove_member - Remove a member from a project
  server.tool(
    'remove_member',
    'Remove a user from a project',
    {
      projectKey: z.string().describe('Project key'),
      userName: z.string().describe('Member to remove (name or username)'),
    },
    async ({ projectKey, userName }) => {
      const upperKey = projectKey.toUpperCase()

      const members = await listMembers(upperKey)
      if (members.error) return errorResponse(members.error)
      const found = findMember(members.data ?? [], userName)
      if (!found.member) return errorResponse(found.error)

      // Use the API to remove the member (enforces authorization)
      const result = await apiRemoveMember(upperKey, found.member.id)

      if (result.error) {
        return errorResponse(result.error)
      }

      // Escape user-controlled user name
      return textResponse(`Removed **${escapeMarkdown(found.member.user.name)}** from ${upperKey}`)
    },
  )

  // change_member_role - Change a member's role
  server.tool(
    'change_member_role',
    "Change a project member's role",
    {
      projectKey: z.string().describe('Project key'),
      userName: z.string().describe('Member whose role changes (name or username)'),
      role: z.string().describe('New role name'),
    },
    async ({ projectKey, userName, role }) => {
      const upperKey = projectKey.toUpperCase()

      const members = await listMembers(upperKey)
      if (members.error) return errorResponse(members.error)
      const found = findMember(members.data ?? [], userName)
      if (!found.member) return errorResponse(found.error)

      const roles = await listProjectRoles(upperKey)
      if (roles.error) return errorResponse(roles.error)
      const newRole = findRole(roles.data ?? [], role)
      if (!newRole) return roleNotFound(roles.data ?? [], role)

      const previousRoleName = found.member.role.name

      // Use the API to update the member role (enforces authorization)
      const result = await apiUpdateMemberRole(upperKey, found.member.id, newRole.id)

      if (result.error) {
        return errorResponse(result.error)
      }

      // Escape user-controlled user and role names
      return textResponse(
        `Changed **${escapeMarkdown(found.member.user.name)}**'s role in ${upperKey}: ${escapeMarkdown(previousRoleName)} -> ${escapeMarkdown(newRole.name)}`,
      )
    },
  )

  // list_users - List all users in the system
  server.tool(
    'list_users',
    "List all users in the system (needs a system admin's API key)",
    {
      limit: z.coerce.number().min(1).max(100).default(50).describe('Max results'),
    },
    async ({ limit }) => {
      const result = await listUsers()
      if (result.error) {
        return errorResponse(
          `${result.error}. Only a system admin can list every user; use list_members for the members of a project.`,
        )
      }
      const users = (result.data ?? []).filter((u) => u.isActive !== false).slice(0, limit)

      const lines: string[] = []
      lines.push('# Users')
      lines.push('')
      lines.push('| Name | Username | Email | Admin | Projects |')
      lines.push('|------|----------|-------|-------|----------|')
      for (const u of users) {
        // Escape user-controlled fields for safe table rendering
        const name = safeTableCell(u.name, 30)
        const username = safeTableCell(u.username, 20)
        const email = u.email ? safeTableCell(u.email, 40) : '-'
        lines.push(
          `| ${name} | ${username} | ${email} | ${u.isSystemAdmin ? 'Yes' : '-'} | ${u._count?.projects ?? '-'} |`,
        )
      }
      lines.push('')
      lines.push(`Total: ${users.length} user(s)`)

      return textResponse(lines.join('\n'))
    },
  )

  // get_user - Get a user's full profile
  server.tool(
    'get_user',
    "Look up a user's profile and project memberships. A system admin's key can look up anyone by name, username, or email; any other key only its own user, by username.",
    {
      user: z
        .string()
        .describe('Username (system admins: display name, username, or email address)'),
    },
    async ({ user: query }) => {
      // With a system admin's key, find the account among all of them. With any
      // other key the server answers for the key's own username only.
      let username = query.trim()
      const all = await listUsers()
      if (!all.error) {
        const input = username.toLowerCase()
        const users = (all.data ?? []).filter(
          (u) =>
            u.name.toLowerCase().includes(input) ||
            u.username.toLowerCase().includes(input) ||
            (u.email?.toLowerCase().includes(input) ?? false),
        )

        if (users.length === 0) {
          return errorResponse(
            `No user found matching "${query}". Try searching by display name, username, or email.`,
          )
        }

        // If multiple matches, return a disambiguation list
        if (users.length > 1) {
          const lines: string[] = []
          lines.push(`# Multiple users match "${escapeMarkdown(query)}"`)
          lines.push('')
          lines.push('Please be more specific. Matching users:')
          lines.push('')
          lines.push('| Name | Username | Email | Active |')
          lines.push('|------|----------|-------|--------|')
          for (const u of users) {
            const name = safeTableCell(u.name, 30)
            const uname = safeTableCell(u.username, 25)
            const email = u.email ? safeTableCell(u.email, 40) : '-'
            const active = u.isActive === false ? 'No' : 'Yes'
            lines.push(`| ${name} | ${uname} | ${email} | ${active} |`)
          }
          lines.push('')
          lines.push(`Total: ${users.length} match(es)`)

          return textResponse(lines.join('\n'))
        }

        username = users[0].username
      }

      const profile = await getUserProfile(username)
      if (profile.error || !profile.data) {
        return errorResponse(
          all.error
            ? `${profile.error ?? 'User not found'}. Without a system admin's key, only your own profile can be read (by your username).`
            : (profile.error ?? 'User not found'),
        )
      }

      const u = profile.data
      const lines: string[] = []

      lines.push(`# ${escapeMarkdown(u.name)}`)
      lines.push('')

      // Core profile fields
      lines.push(`**Username:** ${escapeMarkdown(u.username)}  `)
      lines.push(`**Email:** ${u.email ? escapeMarkdown(u.email) : 'Not set'}  `)
      lines.push(`**System Admin:** ${u.isSystemAdmin ? 'Yes' : 'No'}  `)
      lines.push(`**Active:** ${u.isActive === false ? 'No' : 'Yes'}  `)
      lines.push(`**Created:** ${formatDate(new Date(u.createdAt))}  `)
      if (u.avatar) {
        lines.push(`**Avatar:** ${escapeMarkdown(u.avatar)}  `)
      }

      // Project memberships
      lines.push('')
      lines.push('## Projects')
      lines.push('')
      if (u.projects.length === 0) {
        lines.push('No project memberships.')
      } else {
        lines.push('| Project | Key | Role |')
        lines.push('|---------|-----|------|')
        for (const m of u.projects) {
          const projectName = safeTableCell(m.project.name, 30)
          const role = safeTableCell(m.role.name, 20)
          lines.push(`| ${projectName} | ${m.project.key} | ${role} |`)
        }
        lines.push('')
        lines.push(`Total: ${u.projects.length} project(s)`)
      }

      return textResponse(lines.join('\n'))
    },
  )
}
