import { createHash } from 'node:crypto'
import { headers } from 'next/headers'
import type { Prisma } from '@/generated/prisma/client'
import { ForbiddenError, NotFoundError, UnauthorizedError } from '@/lib/api-errors'
import { auth } from '@/lib/auth'
import { db } from '@/lib/db'
import { DEMO_USER, isDemoMode } from '@/lib/demo'
import { logger } from '@/lib/logger'
import type { Permission } from '@/lib/permissions'
import {
  hasAnyPermission as checkAnyPermission,
  hasPermission as checkPermission,
  getEffectivePermissions,
  isMember,
} from '@/lib/permissions/check'

/**
 * Represents an authenticated user, returned by getCurrentUser() and requireAuth().
 * Browser session users will have agentId/agentName as undefined.
 * MCP API key users will have agentId/agentName populated when an Agent record exists.
 */
export type AuthenticatedUser = {
  id: string
  username: string
  email: string | null
  name: string | null
  avatar: string | null
  isSystemAdmin: boolean
  isActive: boolean
  agentId?: string
  agentName?: string
}

/**
 * Hash an MCP API key using SHA-256
 * Must match the hashing in mcp-key/route.ts
 */
function hashMcpKey(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex')
}

/**
 * Check if the current request is authenticated via MCP API key.
 * Hashes the incoming key and looks up the user by the hash.
 * Uses timing-safe comparison to prevent timing attacks on key enumeration.
 * Returns the user if found and active, null otherwise.
 */
async function getMcpUser() {
  const headersList = await headers()
  const apiKey = headersList.get('X-MCP-API-Key')

  if (!apiKey) {
    return null
  }

  // Validate key format before hashing (prevents wasting resources on invalid keys)
  if (!apiKey.startsWith('mcp_') || apiKey.length !== 68) {
    // Do a dummy hash to maintain constant time for format validation
    hashMcpKey(`mcp_${'0'.repeat(64)}`)
    return null
  }

  // Hash the incoming key - this is deterministic so we can use it for lookup
  const keyHash = hashMcpKey(apiKey)

  // Look up user by the exact hash
  // Since SHA-256 produces unique hashes, this is effectively a constant-time
  // comparison from the perspective of an attacker - the database either
  // finds a match or doesn't, with no information leakage about partial matches
  const user = await db.user.findUnique({
    where: { mcpApiKey: keyHash },
    select: {
      id: true,
      username: true,
      email: true,
      name: true,
      avatar: true,
      isSystemAdmin: true,
      isActive: true,
    },
  })

  // Only return active users
  if (!user?.isActive) {
    return null
  }

  // Look up the Agent record with the same apiKeyHash
  let agentId: string | undefined
  let agentName: string | undefined

  try {
    const agent = await db.agent.findUnique({
      where: { apiKeyHash: keyHash },
      select: { id: true, name: true, lastActiveAt: true, isActive: true },
    })

    if (agent?.isActive) {
      agentId = agent.id
      agentName = agent.name

      // Update lastActiveAt if more than 5 minutes since last update
      const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000)
      if (!agent.lastActiveAt || agent.lastActiveAt < fiveMinutesAgo) {
        // Fire-and-forget: don't block the auth response
        db.agent
          .update({
            where: { id: agent.id },
            data: { lastActiveAt: new Date() },
          })
          .catch((err: unknown) => {
            logger.error(
              'Failed to update Agent.lastActiveAt',
              err instanceof Error ? err : undefined,
            )
          })
      }
    }
  } catch {
    // Agent lookup failure should not block authentication
    // Keys generated before PUNT-299 won't have Agent records
  }

  return {
    id: user.id,
    username: user.username,
    email: user.email,
    name: user.name,
    avatar: user.avatar,
    isSystemAdmin: user.isSystemAdmin,
    isActive: user.isActive,
    agentId,
    agentName,
  } satisfies AuthenticatedUser
}

/**
 * Get the current user from server-side session
 * Returns null if not authenticated
 */
export async function getCurrentUser(): Promise<AuthenticatedUser | null> {
  // Check for MCP API key first (internal service calls)
  const mcpUser = await getMcpUser()
  if (mcpUser) {
    return mcpUser
  }

  // Demo mode: return demo user
  if (isDemoMode()) {
    return {
      id: DEMO_USER.id,
      username: DEMO_USER.username,
      email: DEMO_USER.email,
      name: DEMO_USER.name,
      avatar: DEMO_USER.avatar,
      isSystemAdmin: DEMO_USER.isSystemAdmin,
      isActive: DEMO_USER.isActive,
    }
  }

  const session = await auth()

  if (!session?.user?.id) {
    return null
  }

  // The jwt callback has just read this row to accept the session. It is read
  // again on purpose: a session says who somebody is, and this is where every
  // request learns whether the account still exists, is active and is an admin.
  // Nothing in between (a claim left out, a callback changed) can stand in.
  const user = await db.user.findUnique({
    where: { id: session.user.id },
    select: {
      id: true,
      username: true,
      email: true,
      name: true,
      avatar: true,
      isSystemAdmin: true,
      isActive: true,
    },
  })

  return user
}

/**
 * The browser session the current request is authenticated with, for binding
 * a short-lived re-auth grant to it (see reauth.ts): a grant issued in one
 * session must not work in another session of the same user.
 *
 * The session is identified by the moment it signed in, a claim that is set
 * at sign-in and moves only when the server renews the session after a
 * two-factor change (auth.ts). That change moves passwordChangedAt as well,
 * which ends a grant in any case.
 *
 * Returns null when there is nothing to bind to: no session cookie (a request
 * authenticated with an API key alone), demo mode, a rejected session, or a
 * session from before that claim existed.
 */
export async function getSessionBinding(): Promise<{ userId: string; sessionId: string } | null> {
  if (isDemoMode()) return null

  const session = await auth()
  if (!session?.user?.id || typeof session.signedInAt !== 'number') {
    return null
  }
  return { userId: session.user.id, sessionId: String(session.signedInAt) }
}

/**
 * Require authentication - throws if not authenticated.
 *
 * The helpers in this file throw the typed errors of `@/lib/api-errors`
 * (401 / 403 / 404), which `handleApiError` maps to a response. The messages
 * are unchanged from when they were plain `Error`s.
 */
export async function requireAuth() {
  const user = await getCurrentUser()

  if (!user) {
    throw new UnauthorizedError()
  }

  if (!user.isActive) {
    throw new ForbiddenError('Account disabled')
  }

  return user
}

/**
 * Require system admin - throws if not system admin
 */
export async function requireSystemAdmin() {
  const user = await requireAuth()

  if (!user.isSystemAdmin) {
    throw new ForbiddenError('Forbidden: System admin required')
  }

  return user
}

/**
 * Check if a user is a system admin
 */
async function isUserSystemAdmin(userId: string): Promise<boolean> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { isSystemAdmin: true },
  })
  return user?.isSystemAdmin ?? false
}

/**
 * Get a user's project membership
 * Returns null if user is not a member
 */
export async function getProjectMembership(userId: string, projectId: string) {
  return db.projectMember.findUnique({
    where: { userId_projectId: { userId, projectId } },
    select: { role: { select: { name: true } } },
  })
}

/**
 * Resolve a project key (e.g., "PUNT") to its database ID
 * Returns the project ID if found, null otherwise
 */
export async function resolveProjectKey(keyOrId: string): Promise<string | null> {
  // First try to find by exact key match (keys are stored uppercase)
  const projectByKey = await db.project.findUnique({
    where: { key: keyOrId.toUpperCase() },
    select: { id: true },
  })

  if (projectByKey) {
    return projectByKey.id
  }

  // Fallback: check if it's a valid project ID (for backwards compatibility)
  const projectById = await db.project.findUnique({
    where: { id: keyOrId },
    select: { id: true },
  })

  return projectById?.id ?? null
}

/**
 * Resolve a project key to ID. Throws a `NotFoundError` (404 through
 * `handleApiError`) when there is no such project.
 */
export async function requireProjectByKey(keyOrId: string): Promise<string> {
  const projectId = await resolveProjectKey(keyOrId)
  if (!projectId) {
    throw new NotFoundError('Project')
  }
  return projectId
}

/**
 * Require project membership - throws if not a member
 * System admins have unrestricted access to all projects
 */
export async function requireProjectMember(userId: string, projectId: string) {
  // System admins bypass membership checks - they have virtual owner access
  if (await isUserSystemAdmin(userId)) {
    return { role: 'owner' as const }
  }

  const membership = await getProjectMembership(userId, projectId)
  if (!membership) {
    throw new ForbiddenError('Forbidden: Not a project member')
  }
  return membership
}

/**
 * Require project admin role - throws if not admin or owner
 * System admins have unrestricted access to all projects
 */
export async function requireProjectAdmin(userId: string, projectId: string) {
  // System admins bypass membership checks - they have virtual owner access
  if (await isUserSystemAdmin(userId)) {
    return { role: 'owner' as const }
  }

  const membership = await getProjectMembership(userId, projectId)
  if (!membership) {
    throw new ForbiddenError('Forbidden: Not a project member')
  }
  if (membership.role.name !== 'Owner' && membership.role.name !== 'Admin') {
    throw new ForbiddenError('Forbidden: Admin role required')
  }
  return membership
}

/**
 * Require project owner role - throws if not owner
 * System admins have unrestricted access to all projects
 * @deprecated Use requirePermission() with specific permissions instead
 */
export async function requireProjectOwner(userId: string, projectId: string) {
  // System admins bypass membership checks - they have virtual owner access
  if (await isUserSystemAdmin(userId)) {
    return { role: 'owner' as const }
  }

  const membership = await getProjectMembership(userId, projectId)
  if (!membership) {
    throw new ForbiddenError('Forbidden: Not a project member')
  }
  if (membership.role.name !== 'Owner') {
    throw new ForbiddenError('Forbidden: Owner role required')
  }
  return membership
}

// ============================================================================
// New Granular Permission System
// ============================================================================

/**
 * Require a specific permission - throws if not authorized
 *
 * @param client - The transaction to read in, for a change that is decided
 *   under the project's lock (`@/lib/permissions/locked-change`)
 */
export async function requirePermission(
  userId: string,
  projectId: string,
  permission: Permission,
  client?: Prisma.TransactionClient,
) {
  const hasAccess = await checkPermission(
    userId,
    projectId,
    permission,
    ...(client ? [client] : []),
  )
  if (!hasAccess) {
    throw new ForbiddenError(`Forbidden: Missing permission ${permission}`)
  }
  return true
}

/**
 * Require any of the specified permissions - throws if none are present
 */
export async function requireAnyPermission(
  userId: string,
  projectId: string,
  permissions: Permission[],
) {
  const hasAccess = await checkAnyPermission(userId, projectId, permissions)
  if (!hasAccess) {
    throw new ForbiddenError('Forbidden: Missing required permissions')
  }
  return true
}

/**
 * Require project membership (any role) - throws if not a member
 * This is the minimum check for accessing project resources
 */
export async function requireMembership(userId: string, projectId: string) {
  const membershipExists = await isMember(userId, projectId)
  if (!membershipExists) {
    throw new ForbiddenError('Forbidden: Not a project member')
  }
  return true
}

/**
 * Context-aware permission check for "own" vs "any" resources.
 * Used for tickets, comments, attachments where ownership matters.
 */
export async function requireResourcePermission(
  userId: string,
  projectId: string,
  resourceOwnerId: string | null,
  ownPermission: Permission,
  anyPermission: Permission,
) {
  const { permissions, isSystemAdmin } = await getEffectivePermissions(userId, projectId)

  // System admins can do anything
  if (isSystemAdmin) return true

  // Check "any" permission first
  if (permissions.has(anyPermission)) return true

  // Check "own" permission if resource is owned by user
  if (resourceOwnerId === userId && permissions.has(ownPermission)) {
    return true
  }

  throw new ForbiddenError(`Forbidden: Missing permission to modify this resource`)
}

/**
 * Check ticket edit/delete permissions based on ownership.
 */
export async function requireTicketPermission(
  userId: string,
  projectId: string,
  ticketCreatorId: string | null,
  _action: 'edit' | 'delete',
) {
  const ownPermission = 'tickets.manage_own' as Permission
  const anyPermission = 'tickets.manage_any' as Permission

  return requireResourcePermission(userId, projectId, ticketCreatorId, ownPermission, anyPermission)
}

/**
 * Check comment edit/delete permissions based on ownership.
 */
export async function requireCommentPermission(
  userId: string,
  projectId: string,
  commentAuthorId: string | null,
  _action: 'edit' | 'delete',
) {
  // Users can always edit/delete their own comments (implicit permission)
  if (commentAuthorId === userId) {
    return true
  }

  // For others' comments, need moderation permission
  const anyPermission = 'comments.manage_any' as Permission
  const { permissions, isSystemAdmin } = await getEffectivePermissions(userId, projectId)

  if (isSystemAdmin || permissions.has(anyPermission)) {
    return true
  }

  throw new ForbiddenError('Forbidden: Cannot modify this comment')
}

/**
 * Check attachment delete permissions based on ownership.
 */
export async function requireAttachmentPermission(
  userId: string,
  projectId: string,
  attachmentUploaderId: string | null,
  _action: 'delete',
) {
  // Users can always delete their own attachments (implicit permission)
  if (attachmentUploaderId === userId) {
    return true
  }

  // For others' attachments, need moderation permission
  const anyPermission = 'attachments.manage_any' as Permission
  const { permissions, isSystemAdmin } = await getEffectivePermissions(userId, projectId)

  if (isSystemAdmin || permissions.has(anyPermission)) {
    return true
  }

  throw new ForbiddenError('Forbidden: Cannot delete this attachment')
}

// Re-export Permission type for convenience
export type { Permission }
