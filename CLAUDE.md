# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

PUNT (Project Unified Nimble Tracker) is a local-first ticketing system with Jira-like backlog + Kanban board. Built with Next.js 16 (App Router), React 19, TypeScript, PostgreSQL/Prisma, Zustand for state management, and NextAuth.js v5 for authentication.

## Commands

```bash
# Setup
pnpm run setup        # Guided installer (DB, env, admin user, or demo mode)
                      # NOTE: "pnpm setup" runs pnpm's built-in; always use "pnpm run setup"

# Development
pnpm dev              # Start dev server with Turbopack (port 3000)

# Database (PostgreSQL)
pnpm db:generate      # Generate Prisma client after schema changes
pnpm db:push          # Push schema to PostgreSQL
pnpm db:migrate       # Create migration + push
pnpm db:studio        # Visual database browser

# Testing
pnpm test             # Run tests once
pnpm test:watch       # Watch mode
pnpm test src/stores/__tests__/board-store.test.ts     # Run single test file (no "--" before it: that runs the whole suite)

# Linting (Biome) - enforced via pre-commit hooks
pnpm lint             # Check for issues
pnpm lint:fix         # Auto-fix issues
pnpm format           # Format code
```

### Linting Enforcement

Biome linting is enforced automatically:

- **Pre-commit hooks**: husky + lint-staged runs `biome check --write` on staged JS/TS/JSON files before each commit. Commits fail if unfixable errors exist.
- **VS Code integration**: `.vscode/settings.json` configures Biome as default formatter with format-on-save and auto-organize imports. `.vscode/extensions.json` recommends the Biome extension.
- **Auto-setup**: The `"prepare": "husky"` script initializes hooks on `pnpm install`.

Key files:
- `biome.json` - Biome configuration (recommended rules, formatting options)
- `.husky/pre-commit` - Pre-commit hook script
- `.vscode/settings.json` - VS Code editor settings
- `.vscode/extensions.json` - Recommended extensions

## Architecture

### Demo Mode

When `NEXT_PUBLIC_DEMO_MODE=true`, the app runs entirely client-side:
- No database connection required
- All data stored in localStorage (prefixed with `punt-demo-`)
- Auto-authenticated as a demo user with admin privileges
- Uses `DemoDataProvider` instead of `APIDataProvider`
- **Never calls the app's API.** What the demo offers is served from the browser; what needs a server is not offered: file and avatar uploads (`FileUpload` shows a note, the image dialog takes URLs only), the Claude chat (not mounted, no Ctrl+I, no preference), MCP keys, agents, "Log out" and the auth pages (`(auth)/layout.tsx` redirects to `/`). User accounts are read-only (`refuseUserManagementInDemo()` before a dialog opens or a request is made); name, email and avatar colour changes last until the page is reloaded
- Guard: in demo mode `apiFetch()` does not send a request to `/api/*`. It logs which call was attempted and throws an `HttpError` (403, so neither a query nor an undo is retried). If you see that message, add the missing demo branch: a method of `DataProvider` first, `isDemoMode()` in a component only to leave something out. `src/__tests__/demo-mode-api-calls.test.tsx` runs the demo against the real storage and fails on any request

**Key files:**
- `src/lib/demo/demo-config.ts` - Demo mode detection (`isDemoMode()`) and demo user definitions
- `src/lib/demo/demo-storage.ts` - localStorage-based data storage
- `src/lib/demo/demo-data.ts` - Initial demo data (projects, tickets, sprints)
- `src/lib/demo/read-only-users.ts` - `refuseUserManagementInDemo()`
- `src/lib/data-provider/demo-provider.ts` - DataProvider implementation for demo mode
- `src/lib/data-provider/api-provider.ts` - DataProvider implementation for production (API calls)
- `src/lib/data-provider/index.ts` - Factory function `getDataProvider()` that returns the appropriate provider

**Data Provider Pattern:**
All data operations go through the `DataProvider` interface, which abstracts whether data comes from the API or localStorage. Components use React Query hooks (`src/hooks/queries/`) that internally call `getDataProvider()`. Adding, changing and removing project members goes through it as well (`addMember`, `updateMember`, `removeMember`), from the Members and Roles tabs, the user page and the admin undo alike.

### Authentication (NextAuth.js v5)

**Key files:**
- `src/lib/auth.ts` - Main NextAuth config with credentials provider
- `src/lib/auth.config.ts` - Config for the proxy: the `authorized` callback decides what a request without a session gets
- `src/proxy.ts` - Route protection (Next.js 16 proxy, formerly middleware): pages redirect to `/login`, API requests get 401
- `src/lib/auth-helpers.ts` - Server-side utilities: `getCurrentUser()`, `requireAuth()`, `requireSystemAdmin()`, `requireProjectMember()`, `requireProjectAdmin()`, `requireProjectOwner()`
- `src/lib/url-validation.ts` - Safe redirect URL validation (`isValidRedirectUrl()`, `getSafeRedirectUrl()`)
- `src/lib/reauth.ts` - Password confirmation before sensitive actions: `requireReauth()`, the re-auth grant (`issueReauthGrant()`)

**Flow:**
- Credentials provider with Zod validation (username/email + password)
- bcryptjs hashing (12 salt rounds) via `src/lib/password.ts`
- JWT session strategy with tokens in HTTP-only cookies
- Session/Account models exist in the schema, but no Auth.js database adapter is used (credentials + JWT only)
- `isActive` flag checked before login (soft delete mechanism)
- `passwordChangedAt` field invalidates sessions after password change. A session token carries `signedInAt` and the `passwordChangedAt` value its sign-in was verified against; the jwt callback rejects it when `passwordChangedAt` is later than `signedInAt` or no longer equal to that value (a change that lands while a sign-in is in progress)
- Moving `passwordChangedAt` signs out every session of the user (password change or reset, admin 2FA reset). Enabling or disabling 2FA moves it too and then re-issues the acting request's cookie, so only the other sessions end: `updateUserAndEndOtherSessions()` in `src/lib/session-renewal.ts`, then `renewCurrentSession()` in `src/lib/auth.ts`. The renewal is an in-process scope around one server-side `unstable_update()` call, used once; nothing a client sends (including `useSession().update()`) can renew a session. The `user.updated` notice for it carries `totpEnabled` with `sessionInvalidated`: a tab that receives that asks the server before signing out (`signOutIfSessionRejected()`), and the route sends it with `afterResponse()` so the re-issued cookie arrives first
- Signing out ends the session on the server: the `signOut` event in `src/lib/auth.ts` records the session (user id + `signedInAt`) as revoked (`revokeSession()` in `src/lib/session-revocation.ts`) and closes the user's event streams, and the jwt callback rejects a revoked session, so a copy of the cookie made before the sign-out is refused. The other sessions of the user are not affected. The record is a row in the `RateLimit` table (endpoint `session/revoked`, like used undo tokens: no table of its own), kept for the lifetime of a cookie (`SESSION_MAX_AGE_SECONDS` in `src/lib/session-lifetime.ts`, 30 days, passed to Auth.js as `session.maxAge`) and then swept. The jwt callback reads it together with the user in ONE query (`loadSessionUser()` in `src/lib/session-user.ts`): do not add a second read to that callback. A token from before the `signedInAt` claim names no session and cannot be revoked
- The session cookie is issued only at sign-in, by `/api/auth/session` and by the server-side renewal (never by the proxy), and by `/api/auth/session` only for a session the server accepts: an answer without a user carries no session cookie (`withoutRejectedSessionCookie()` in `src/lib/proxy-session-cookie.ts`), so a late answer cannot replace a renewed cookie with a rejected one. `SessionProvider` refetches the session every hour (`SESSION_REFETCH_INTERVAL_SECONDS`), on focus and on load, which is what moves the 30-day expiry along: an open tab is not signed out mid-work. A token already marked `invalidated` is not a session for the proxy either (`session` callback in `auth.config.ts`)
- Two-factor (TOTP + recovery codes): `verifyAndConsumeSecondFactor()` in `src/lib/second-factor.ts` is where a code is accepted, for sign-in (`authorize()`) and, through `requireReauth()`, for every re-authenticated action. It verifies and uses the code up in one conditional write, so one code authorises one request. `User.totpLastUsedAt` holds the start of the time step of the last accepted TOTP code; only a code from a later step is accepted (RFC 6238 section 5.2). `checkSecondFactor()` is the look-only form for the login pre-check. New code that authorises something with a code should call it rather than `verifyTotpToken()`/`verifyRecoveryCode()`.
- The login form calls `/api/auth/check-2fa` and `/api/auth/2fa/verify` first (readable errors), then `signIn`. `authorize()` enforces the same `auth/login` and `auth/2fa` limits on the same counters, because the sign-in callback can be posted to directly; a refused attempt throws a `CredentialsSignin` with `code: 'rate_limited'`

**Re-authentication** (`src/lib/reauth.ts`): a sensitive action is confirmed with the user's password, plus a 2FA code when the account has 2FA.
- `requireReauth(request, user, credentials, options?)` is the only place that check is made. A route calls it with the user from `requireAuth()`/`requireSystemAdmin()` and the credentials from its body, and returns the response it gets back, if any. It checks the password, uses up the second factor (`verifyAndConsumeSecondFactor()`, recovery codes normalised as at sign-in) and limits wrong guesses. Do not write a local `verifyReauth`, and never read a flag from the request that says the check may be skipped: the server decides from the action alone. `PATCH /api/admin/users/[username]` once trusted `skipReauth: true` (PUNT-456).
- Wrong guesses share one budget per user id on every route (`auth/reauth`, 5 per 15 minutes; a right confirmation is refunded), whatever the request headers. When it is used up the answer is 429, with the right password too.
- No credentials in the request: `400 { error, reauthRequired: true }`. Credentials in the request are always checked, grant or not.
- **Re-auth grant**: bulk changes and undo/redo on the admin Users page make many requests for one confirmation. `POST /api/me/reauth` (`{ password, totpCode?, isRecoveryCode?, purpose }`) checks the credentials once and sets the cookie `punt.reauth.<purpose>` (HTTP-only, `SameSite=Strict`): an HMAC-signed statement (key derived from `AUTH_SECRET`) naming the user, the session (`signedInAt`, via `getSessionBinding()`), the purpose, the user's `passwordChangedAt` and an expiry. A route accepts it only by passing `{ grant: '<purpose>' }` to `requireReauth()`. It is valid for that user in that session until it expires (5 minutes, fixed, not extended by use; `REAUTH_GRANT_TTL_SECONDS`, at most 900), until sign-out (the `[...nextauth]` route clears the cookie, and the session is revoked on the server, so a copy of both cookies is refused at `requireAuth()`) and until the password is changed or reset (`passwordChangedAt` no longer matches). Nothing is stored server-side, so it works across instances. A request without a browser session (MCP API key) cannot get or use one.
- There are two purposes (`REAUTH_PURPOSES`). `admin-users` is accepted only by `PATCH /api/admin/users/[username]` for `isSystemAdmin`/`isActive` changes. `2fa-setup` is accepted only by `POST /api/me/2fa/setup` and `POST /api/me/2fa/verify`, so that one confirmation covers showing the secret and entering the first code; it ends when 2FA is switched on (`passwordChangedAt` moves). Everything else (create/delete user, one or several; an admin changing a user's email, password or 2FA; disabling 2FA and regenerating recovery codes; database operations, project deletion, API keys, own password/email/account) needs credentials in the request itself. Add a purpose only for an action that really spans several requests.
- Client: send the request without credentials; when the answer has `reauthRequired` (`isReauthRequired()` in `src/lib/reauth-client.ts`), `useReauthGate(purpose)` (`src/hooks/use-reauth-gate.ts`) opens `ReauthDialog`, confirms through `/api/me/reauth` and runs the action again. The password is never kept in memory. Admin undo/redo keeps its entry when refused (`restoreFailedUndo/Redo`), so Ctrl+Z after the grant has expired asks again and then applies.
- Every route that confirms a password calls `requireReauth()`; none carries its own copy of the check. API-key clients have no browser session and so no grant: they send the password with the request (the MCP `delete_project` tool takes `confirmPassword`, which the agent asks the user for).
- A test that mocks `@/lib/rate-limit` uses `mockRateLimitModule()` from `src/__tests__/utils/rate-limit-mock.ts`: its results carry `refund`, which `requireReauth()` calls after a right password.

**Protected routes:** All routes except `/api/auth/*`, `/api/branding`, `/api/webhooks/*`, the auth pages (`/login`, `/register`, `/forgot-password`, `/reset-password`, `/verify-email`, `/setup`) and `/invite/*`. For an unauthenticated request the proxy redirects a page to `/login?callbackUrl={path}` and answers an `/api/*` request with `401 {"error":"Unauthorized"}` (never a redirect). API requests carrying `X-MCP-API-Key` or `X-API-Key` pass the proxy; the route handler validates the key. The proxy only checks that the session cookie decodes: route handlers do the real check with `requireAuth()`. A signed-in user is redirected from the auth pages to `/`, except from the links sent by email, `/verify-email?token=` and `/reset-password?token=`: the token names the account, whoever is signed in. `/uploads/*` is outside the proxy's matcher: its route handler authenticates each request itself (see "Upload access").

**Client hooks** (`src/hooks/use-current-user.ts`):
- `useCurrentUser()` - Returns `UserSummary | null`
- `useIsAuthenticated()` - Returns `{ isAuthenticated, isLoading }`
- `useIsSystemAdmin()` - Returns `{ isSystemAdmin, isLoading }`

**Permission hooks** (`src/hooks/use-permissions.ts`):
- `useMyPermissions(projectId)` - Returns `{ permissions, isLoading }` for current user
- `useHasPermission(projectId, permission)` - Returns `boolean | undefined` (undefined while loading)
- `useHasAnyPermission(projectId, permissions[])` - Returns `boolean | undefined`
- Used in project settings page to wait for permissions before showing content (avoids "Access Denied" flash)

**Password requirements:** Min 12 chars, 1 uppercase, 1 lowercase, 1 number.

**Project authorization** (`src/lib/auth-helpers.ts`):
- `requireProjectMember(userId, projectId)` - Requires any project membership
- `requireProjectAdmin(userId, projectId)` - Requires admin or owner role
- `requireProjectOwner(userId, projectId)` - Requires owner role only
- Used in `/api/projects/[projectId]` routes: GET requires member, PATCH requires admin, DELETE requires owner
- `requireProjectByKey(keyOrId)` - Resolves a key or id; throws `NotFoundError` for an unknown project

**Status codes from the helpers:** they throw typed errors (`src/lib/api-errors.ts`) and `handleApiError(error, action)` answers with the error's status: 401 not signed in, 404 unknown project, 403 signed in but not a member or lacking the permission (in that order, so only signed-in users can tell a missing project from one they cannot see). End a route's `catch` with `handleApiError`; do not match on `error.message`. Throw a typed error, never a plain `Error`, for anything that is the caller's fault.

### Chat providers

`POST /api/chat` answers through the provider the user chose (`src/lib/chat/providers/`): the Anthropic API with the user's own key, or the Claude CLI.

- **Anthropic API key**: `User.anthropicApiKey` is encrypted. Write it with `encryptAnthropicKey()` and read it with `readAnthropicKey()` (`src/lib/chat/anthropic-key.ts`), never directly. Values from before the encryption are still read; `pnpm db:push` (`prisma/encrypt-anthropic-keys.ts`, idempotent) and the import of an older backup convert them. Chat credentials are encrypted with `SESSION_ENCRYPTION_SECRET`, or `AUTH_SECRET` when it is not set (`src/lib/chat/encryption.ts`); a value encrypted with another server's secret counts as missing and the user enters it again.
- **Claude CLI** (experimental): off until a system admin switches it on (`SystemSettings.claudeCliChatEnabled`, default false; Admin > System > Chat). Every entry point asks `isClaudeCliChatEnabled()`: the chat (`unavailableReason()` of the provider), and in `/api/me/claude-session` the upload, the choice of the provider and its MCP servers (403). Leaving the provider and removing the stored session always work.
- **How the CLI runs** (`src/lib/chat/providers/claude-cli-process.ts`, the only place it is started): an allow list of tools (`--tools=` for no built-in ones, `--allowedTools=mcp__punt__*`, `dontAsk`), never a deny list and never an option that skips permissions; the tools it reports at startup are checked again and the run is stopped if there are others. Its environment is built from `PASSED_ON`, so a new server variable does not reach it. Prompt and secrets go through stdin, the environment or files with mode 0600, never through an argument. Only the sign-in fields of the uploaded credentials are written to disk; nothing uploaded may end up in the MCP configuration, where it could name a command. Home and configuration directory are temporary, and the process group and the directory are removed however the run ends. PUNT's MCP server gets `PUNT_API_KEY` and `PUNT_API_URL`, and with both set does not read `.env`.
- After changing the options, check them against the installed CLI (`claude --help`) with a local fake of the API (`ANTHROPIC_BASE_URL`), an empty `CLAUDE_CONFIG_DIR` and a made-up token.

### API Routes

Routes follow RESTful conventions in `src/app/api/`. Key categories:

| Category | Path | Notes |
|----------|------|-------|
| Auth | `/api/auth/*` | NextAuth + register, password reset, email verification |
| User | `/api/me/*` | Profile, password, avatar, MCP key |
| Projects | `/api/projects/[projectId]/*` | CRUD + columns, members, roles, tickets, labels, sprints |
| Admin | `/api/admin/*` | Users, settings, database ops (requires `isSystemAdmin`) |
| SSE | `/api/*/events` | Real-time updates for multi-tab/multi-user sync |
| Fallback | `/api/[...path]` | Any `/api/...` path without a route answers 404 JSON (all methods) instead of falling through to the app's catch-all page |

**Rate limiting** (`src/lib/rate-limit.ts`): Database-backed. Key limits: login 10 failures/15min, register 5/hour, password change 5/15min, wrong guesses when adding a project member 10/15min per person (all limits are in `RATE_LIMITS`). Key a limit by the user id wherever the request is authenticated (`me/*`, admin routes, re-auth); `getClientIp()` is for requests with no user (login, register, password reset), and without `TRUST_PROXY` it is only a fingerprint of request headers, which the client chooses. Answer a refused request with `rateLimitExceeded(result)` from `src/lib/api-utils.ts`, so every 429 has `Retry-After`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (ISO time) and `retryAfter` in the body. `consumeRateLimit(identifier, endpoint)` checks and counts in one atomic statement; there is deliberately no check-only function. Every call counts, except in the sign-in path (`/api/auth/check-2fa`, `/api/auth/2fa/verify` and `authorize()` in `src/lib/auth.ts`, which share the `auth/login` and `auth/2fa` counters) and in `POST /api/projects/[projectId]/members` (`projects/members/add`, non-admins only, keyed by user id), which pass `{ countOnly: 'failures' }` and call `refund()` on the result once the attempt has turned out not to be a failed guess. In all three a wrong password counts on `auth/login` and a wrong code on `auth/2fa`. The `RateLimit` table also holds records that are not counters (used undo tokens `undo-token/used`, signed-out sessions `session/revoked`); `cleanupExpiredRateLimits()` keeps each until it expires, and the admin's "Clear all rate limits" (`DELETE /api/admin/rate-limits`) deletes the counters of every limit in `RATE_LIMITS` and never those records.

**Errors:** every catch block of a route ends in `handleApiError` (`src/lib/api-utils.ts`), which maps the typed errors of the auth helpers (`src/lib/api-errors.ts`: 401/403/404) by status. Do not match error messages by hand. `src/app/api/__tests__/typed-error-guard.test.ts` runs every handler of every `route.ts` against each typed error; a route that uses neither `requireAuth` nor `requireSystemAdmin` goes on its `NO_AUTH_HELPER` list.

### Real-time Events (SSE)

Events are broadcast via Server-Sent Events for multi-tab/multi-user sync.

**Event types:**
- `ticket.created`, `ticket.updated`, `ticket.moved`, `ticket.deleted`. Adding, editing or deleting a comment is a `ticket.updated`; a client refetches the comments of the ticket the event names, if they are on screen (`invalidateTicketComments()`: matched by ticket id, because the drawer's query key holds the project key and the event the id)
- `ticket.link.created`, `ticket.link.deleted` - Ticket relationship changes
- `label.created`, `label.updated`, `label.deleted` - All but `label.created` also refetch tickets (every ticket embeds its labels)
- `sprint.created`, `sprint.updated`, `sprint.started`, `sprint.completed`, `sprint.reopened`, `sprint.deleted` - All but `sprint.created` also refetch tickets (tickets move between sprints server-side and embed their sprint's name/status)
- `column.created`, `column.updated`, `column.deleted`, `column.reordered` - Board column changes (`column.deleted` also refetches tickets, which move to another column)
- `project.created`, `project.updated`, `project.deleted`
- `role.created`, `role.updated`, `role.deleted`, `role.reordered` - Role changes. Sent on the project stream (role list) and on the user stream, where every tab refetches the current user's own permissions in that project
- `member.added`, `member.removed`, `member.role.updated`, `member.overrides.updated` - Project membership changes (`member.overrides.updated`: per-member permission overrides). When the target is the current user, their own permissions and project list are refetched; a removed member is redirected off the project pages
- `user.updated` - Without `changes`: the user's email address was changed or verified (their tabs refresh the session and the verification banner). `isActive: false` or `sessionInvalidated` for the current user signs that tab out; `isSystemAdmin` for the current user refreshes the session, project list and permissions
- `branding.updated` - Logo/app name changes
- `database.wiped` - Full database wipe or import (forces sign out on all tabs)
- `database.projects.wiped` - All projects wiped (invalidates all queries)

**Who receives which events:**

There are three streams. A per-project stream (`/api/projects/[projectId]/events`: tickets, labels, sprints, columns, roles) is opened only for a member of that project. The two global streams (`/api/users/events`, `/api/projects/events`) can be opened by any signed-in user, so each event on them is delivered per user:

| Events | Delivered to |
|--------|--------------|
| `project.created`, `project.updated`, `project.deleted` | Members of that project and system admins. A deleted project has no members left: the route passes the former members to `emitProjectEvent(event, { recipients })` |
| `member.*` | Members of that project, system admins and the user whose membership changed (who is no longer a member after `member.removed`) |
| `role.*` (global copy) | Members of that project and system admins |
| `user.updated` | The user themselves (whole event); system admins (`name`, `avatar`, `avatarColor`, `isActive`, `isSystemAdmin`, `totpEnabled`); users who share a project with them (the same without `totpEnabled`). `sessionInvalidated` and `mcpKeyUpdated` reach the user only. A new field in `changes` reaches only the user until it is added to the lists in `events.ts` |
| `agent.updated` | The agent's owner, system admins and users who share a project with the owner |
| `settings.roles.updated` | System admins |
| `branding.updated`, `database.*` | Everyone |

The user who made the change always receives the event (their other tabs). The audience is read from the database once per event (`src/lib/event-audience.ts`, one query, only for users with a stream open) and never cached, so a membership or admin change applies to streams that are already open. If that query fails, only the users named by the event itself receive it. Each stream receives events in the order they were emitted.

**Key files:**
- `src/lib/events.ts` - In-memory event emitter with `subscribeToProject()`, `emitTicketEvent()`, `emitProjectEvent()`, `emitLabelEvent()`, `emitSprintEvent()`, `emitColumnEvent()`, `emitMemberEvent()`, `emitDatabaseEvent()`. A route connects a client to the global channels only with `subscribeUserStream(userId, channels, send)`, which applies the table above. `subscribeToUsers()`, `subscribeToProjects()` and the other `subscribeTo*` observers of global channels pass on every event unfiltered: they are for in-process use (tests), never for a client stream (a guard test in `src/lib/__tests__/event-streams.test.ts` fails if a route uses one)
- `src/lib/event-audience.ts` - `resolveProjectAudience()`, `resolveUserAudience()`, `resolveSystemAdmins()`: who may receive an event, from the database
- `src/hooks/use-realtime.ts` (per-project stream), `src/hooks/use-realtime-projects.ts` (project list), `src/hooks/use-realtime-users.ts` (users, members, branding) - Client handlers
- `src/lib/session-expiry.ts` - Rejected-session handling: `apiFetch` reports every 401 to `handleUnauthorizedResponse()`, which checks `/api/auth/session` and, if the session is really gone, signs out and redirects to `/login?callbackUrl=<current path>` (a 401 for a wrong confirmation password leaves the session alone). `signOutToLogin()` is the shared exit for the SSE notices above; a session that comes back without a user (`RealtimeUsersProvider`) asks the server once more first (`signOutIfSessionRejected()`), because that answer can be a late one from before the session was renewed
- `src/lib/sse-stream.ts` - `createEventStreamResponse()`, the SSE response shared by the three events routes; registers each stream under its user (and project) so it can be closed
- Access is checked when a stream opens, so whatever takes access away also ends the streams opened under it: `emitMemberEvent()` closes the removed user's streams for that project on `member.removed`; `emitUserEvent()` closes all of a user's streams on `sessionInvalidated` or `isActive: false`, and their project streams on `isSystemAdmin: false`; `emitDatabaseEvent()` closes every per-project stream on `database.projects.wiped`, and on `database.wiped` (wipe or import) every stream except the global ones of the admin who ran it (that tab shows the result and signs itself out). A route that disables, deletes or signs out a user must emit `user.updated` with `changes: { sessionInvalidated: true }`
- Events include `tabId` (via `X-Tab-Id` header) to skip echoing back to originating client
- `user.updated` with a new name or avatar: `useRealtimeUsers` refetches only the cached queries whose data contains that user (`invalidateQueriesShowingUser` in `src/hooks/queries/user-references.ts`), and refreshes the session only for the current user's own change
- 30-second keepalive comments prevent connection timeout
- `X-Accel-Buffering: no` header disables nginx buffering

### State Management (Zustand)

All client-side state lives in Zustand stores with localStorage persistence:

- **board-store**: Kanban columns/tickets per project. Key pattern: `projects: Record<projectId, ColumnWithTickets[]>`. Use `getColumns(projectId)` to access. `updateTickets()` for atomic batch updates (prevents visual glitches during undo/redo). Custom date revival on hydration. Validates localStorage data structure during rehydration to prevent crashes from corrupted data.
- **backlog-store**: Backlog view config (21 columns, multi-filter support, sorting, filter button configuration). Filters by type/priority/status/resolution/assignee/labels/sprint/story-points/due-date. Independent filter button visibility and drag-and-drop ordering. Holds view settings only: the order of the backlog is the tickets' rank on the server, the same for everybody, and a column-header sort is a view setting on top of it. No per-browser ticket order is kept (guard test: `src/__tests__/no-browser-ticket-order.test.ts`).
- **sprint-store**: Sprint-related state for sprint planning view.
- **undo-store**: Undo/redo stack for all reversible actions (delete, move, paste, update, ticketCreate, projectCreate/Delete, columnRename, columnDelete, columnCreate). Each action has `toastId` for UI feedback.
- **admin-undo-store**: Separate undo/redo for admin operations. Handles user management (enable/disable, admin toggle) and project member operations (add, remove, role changes). Supports both single and bulk operations with Ctrl+Z/Y keyboard shortcuts. The stacks are shared by the Users page, each project's Members and Roles tabs and each user's page: a page states its scope and applies the most recent entry in it through `useAdminUndo(scope)` + `useAdminUndoShortcuts()` (`src/hooks/use-admin-undo.ts`, rules in `src/lib/admin-undo.ts`). Do not call the store's `undo()`/`redo()` from a page: they take the top entry whatever it is. A failed request puts its entry back on the stack it came from when it can be retried (network error, 5xx, 401, 429); any other 4xx can never succeed, so the entry is removed and the toast says so, which lets the next Ctrl+Z reach the entry below. Deleting a user removes only that user's entries (`removeUserActions`), not the history. While such a page is open, Ctrl+Z/Y does not reach the ticket undo.
- **selection-store**: Multi-select with `selectedTicketIds: Set<string>`, clipboard via `copiedTicketIds`, and `ticketOrigins` map for arrow key navigation.
- **projects-store**: Project list with sequential numeric ID generation.
- **ui-store**: Modal/drawer/sidebar visibility states and `prefillTicketData` for form pre-population.
- **settings-store**: User preferences and UI settings.

Stores use `_hasHydrated` flag to prevent render before localStorage loads.

### Database (Prisma + PostgreSQL)

Schema in `prisma/schema.prisma`. Key models: User, Project, Ticket, Sprint, Label, Role, Column.

**Native enums:** TicketType, TicketPriority, SprintStatus, InvitationStatus, InvitationRole, SprintEntryType, SprintExitStatus, LinkType. Resolution is kept as `String?` (contains spaces/apostrophes).

**Json fields:** Role.permissions, ProjectMember.overrides, SystemSettings.defaultRolePermissions, User.totpRecoveryCodes, User.enabledMcpServers, Project.environmentBranches, Project.commitPatterns, ProjectSprintSettings.doneColumnIds, ChatMessage.metadata, SystemSettings.allowedImageTypes/allowedVideoTypes/allowedDocumentTypes. These are native PostgreSQL JSON - no manual `JSON.parse()`/`JSON.stringify()` needed. Use `Prisma.DbNull` (not `null`) when setting a nullable Json field to NULL.

**Case-insensitive usernames and emails:** PostgreSQL uses `findFirst` with `mode: 'insensitive'` instead of the old `usernameLower` column. Every lookup of an account by email goes through `equalsIgnoreCase(value)` (`src/lib/case-insensitive.ts`), never `findUnique({ where: { email } })`: addresses are stored as typed, so an exact match misses `Ada@Example.com` when `ada@example.com` is asked for. Prisma compiles `mode: 'insensitive'` to `ILIKE`, in which `_` and `%` are wildcards; `equalsIgnoreCase` escapes them. Usernames go through the same helper: a bare `{ equals, mode: 'insensitive' }` let `a_b` match the user `axb`, at sign-in and on every admin route that takes a username. Label names too. A search (`contains`) has the same wildcards: use `containsIgnoreCase(value)` from the same file (user search, available users, ticket search). `src/__tests__/no-bare-insensitive-equals.test.ts` fails for a bare `equals` or `contains` filter with `mode: 'insensitive'`, or an exact `user.find*({ where: { username | email } })`, anywhere in `src`, `scripts`, `prisma` or `mcp/src`; it has no exceptions. Uniqueness is enforced by expression indexes on `lower(username)` and `lower(email)` that the Prisma schema cannot express: `ensureCustomIndexes()` (`src/lib/custom-indexes.ts`) creates them, run by `prisma/create-indexes.ts` (`pnpm db:push`, `pnpm db:indexes`, and the test global setup). When existing rows collide it lists them and skips that index instead of failing; fix the rows and run `pnpm db:indexes`.

Types generated to `@/generated/prisma/client`, re-exported with relations from `@/types/index.ts`.

**Prisma 7 notes:**
- The client needs a driver adapter. `createPrismaClient()` in `src/lib/prisma-client.ts` is the only place that builds one (node-postgres via `@prisma/adapter-pg`); `src/lib/db.ts` and every script in `prisma/` and `scripts/` use it (the MCP server has no database client). Do not call `new PrismaClient()` directly.
- Import from `@/generated/prisma/client` (there is no index file). Client components must only use `import type` from it, or import enums from `@/generated/prisma/enums`.
- Prisma no longer reads `.env`. Next.js and Vitest load it for the app and tests; `prisma.config.ts` loads it for the CLI; standalone scripts start with `import 'dotenv/config'`.
- The connection URL is in `prisma.config.ts`, not `schema.prisma`.
- `prisma db push` and `prisma migrate dev` no longer regenerate the client; the `db:push` and `db:migrate` scripts run `prisma generate` after them.
- Connection URL parameters are read by node-postgres at runtime but by Prisma's own engine in the CLI, and they disagree: the app uses TLS only when `sslmode` is set (and verifies the certificate), ignores `?schema=` (always `public`), and ignores `connection_limit`/`pool_timeout`/`connect_timeout`. The pool is 10 connections per process. Details are in `.env.example`.
- Unique-constraint errors still have `code === 'P2002'`, but `meta.target` is gone (details are under `meta.driverAdapterError`). Check the code only.
- Stay on the 7.x line: `prisma@latest` is Prisma 8, a rewrite with a different query API.
- `pnpm db:push` also runs the idempotent data scripts in `prisma/` (indexes, sprint and ticket numbers, upload records, encryption of Anthropic keys, ticket order, owner role names). `prisma/backfill-upload-records.ts` does its work once per database (`SystemSettings.uploadRecordsBackfilledAt`): repeating it later would let a pasted `/uploads/` URL claim a file nobody owns.
- Tests sync the schema with a plain `prisma db push`, then create the custom indexes with `prisma/create-indexes.ts` and remove the users, projects and rate limit counters an interrupted run left behind (`src/__tests__/global-setup.ts`, `removeLeftoverTestData()`); do not start two test runs against one test database at the same time. Prisma 7 refuses to run `db push --accept-data-loss` or `migrate reset` for an AI agent without the user's explicit consent; do not work around that. If the test database blocks a schema change, ask the user to reset it.

See `src/lib/prisma-selects.ts` for shared select clauses and `transformTicket()` helper.

### Component Patterns

- **Board**: dnd-kit Kanban with multi-select drag. See `src/components/board/`. A column component gets the tickets the sprint and the filters let through (`column.tickets`); an action on the column itself uses all of them (`allColumns`, the board store). Deleting a column names and moves them all; `DELETE .../columns/[columnId]` answers with the ids it moved (`movedTicketIds`, kept in the undo entry) or, without a target, with `400 { error, ticketCount }`, on which the dialog fetches the board and asks for the target
- **Table**: Unified `TicketTable` shared by backlog/sprints with selection, keyboard nav, drag-and-drop. See `src/components/table/`
- **Tickets**: `TicketForm` with comprehensive fields, ticket links. See `src/components/tickets/`
- **Permissions**: `RolesTab` with drag-and-drop ordering, `RoleEditorPanel`. See `src/components/projects/permissions/`
- **UI**: shadcn/ui in `src/components/ui/`

### Provider Stack (`src/components/providers.tsx`)

```
SessionProvider (NextAuth - refetches the session hourly, which renews the cookie)
  └─ QueryClientProvider (React Query - 1min stale time, no retry on 4xx: `src/lib/query-client.ts`)
       └─ TooltipProvider (Radix)
```

### Key Patterns

- **Optimistic updates**: Store updates happen immediately; the undo entry of a move keeps who sat where before and after it (`boardPlaces()`: ids, ranks and resolutions, not the tickets). A row not saved yet has a placeholder id (`temp-<timestamp>`, `ticket-<timestamp>-<random>`); queries keyed on an id must use `enabled: areServerIds(...)` (`src/lib/temp-id.ts`) so the server is never asked about one.
- **Multi-select**: Click=single, Shift+Click=range, Ctrl/Cmd+Click=toggle. `lastSelectedId` tracks range anchor.
- **Undo/Redo**: Action-centric with project-scoped entries. Toast buttons trigger undo. Undo and redo act on the board as it is now, never by swapping a saved snapshot in or sending a whole saved ticket: undo of a field edit writes back only the fields that edit changed (`restoreTicketEdits` in `src/lib/actions/ticket-edits.ts`), and undo of a move puts the moved tickets back next to the tickets they sat by (`restoreTicketPlaces` in `src/lib/actions/column-restore.ts`), so tickets created, deleted, moved or edited in the meantime keep their state. Edits made outside the `updateTickets` action register with `recordTicketEdit`. Ctrl+Z/Y is carried out by `runUndo()`/`runRedo()` in `src/lib/actions/undo-dispatch.ts`, for every entry type: it takes the undo store's lock, pops the entry and holds the lock until the server has answered, so a second key press while a request is on its way is ignored. The steps live next to it: `undo-entries.ts` (moves, field edits, sprint changes), `column-undo.ts`, `link-undo.ts`, `attachment-undo.ts`, `restore-tickets.ts` (delete, paste, create). A step the server does not carry out says so in a toast and settles its entry by one rule (`src/lib/actions/undo-failure.ts`, `isRetryableStatus()` in `src/lib/http-error.ts`): a failure that may pass (no answer, 5xx, 401, 429) puts the entry back on the stack it came from; any other 4xx (410 for a used or expired undo token) can never succeed, so the entry is dropped and the toast says it can no longer be undone. The board then shows what is stored: `showStoredBoard()` (`src/lib/actions/show-stored.ts`) fetches the tickets (and columns) and puts them on the board itself, because invalidating the query is not enough (the refetch answers with what the query already holds, so the board, which follows the query only when its data changes, would keep showing the failed step). A reorder in the sprint/backlog tables is a `move` entry with `rankOnly` (undo restores the rank and leaves the status alone); a row sent to another section is a `sprintMove` entry whose `ranks` restore its rank together with its sprint.
- **A failed action takes back only itself**: an edit, move or reorder the server refuses is not undone by putting a copy of the board back (that would also wipe what another session or the next action changed meanwhile). `src/lib/actions/rollback.ts` returns only the fields the edit set, or the tickets the move placed, on the board as it is by then, and only where the board still shows what the action put there; the action's undo entry is dropped.
- **Undo takes the history it reverts (activity undo tokens)**: a ticket's history cannot be deleted on its own; there is no endpoint for it. A change that writes history entries (PATCH `/tickets/[ticketId]`, PATCH `/tickets`) answers with an activity undo token per ticket (`_activity.undoToken`, `_activity.undoTokens`): the entries it wrote and the fields it changed, from which value to which (`ActivityUndoData`, `ACTIVITY_UNDO_VERSION`; a test records the shape per version). The undo entry keeps them (`UndoEntry.activityTokens`, `src/lib/actions/activity-tokens.ts`) and the request that reverts the change sends them back as `activityUndoTokens`. The ticket route verifies them and hands them to `updateTicket()` as `options.activityUndoTokens` (no other caller of `updateTicket()` passes any: the chat tool, the git hook and the webhook have no undo). In the transaction of that request `takeBackActivity()` (`src/lib/activity-undo.ts`) claims each token (single use) and deletes the entries only if the request really is the reversal (every field still has the value the change gave it and gets back the value it had) and nobody has changed one of those fields since; then no entries are written for the reversal, so the history is what it was before the change. In every other case (a request that does something else, a token used before, somebody's edit of the same field in between) nothing is removed and the request is an ordinary change that writes its own entries. Redo is an ordinary change and is answered with a new token. A change undone before its answer arrived has no token yet: the history then shows the change and its reversal. Sprint-history rows and the "blocker resolved" entries on other tickets are not taken back.
- **Undo of an edit made from a tab that was behind**: PATCH `/tickets/[ticketId]` also answers with `_previous` (the ticket's column, rank and resolution as stored just before). `applyServerCoupling()` corrects the board and `correctEditEntry()` the undo entry (both in `src/lib/actions/server-coupling.ts`), so undo returns the ticket to the column and resolution it had on the server, not to what the stale tab showed.
- **Ticket edits send only what changed**: An edit (context menu, bulk edit, drawer, keyboard) sends the fields the user changed and nothing the tab merely shows. A tab can be behind (event stream down), and a `columnId` or `resolution` sent "to be sure" would move the ticket back or reopen it. Resolution and status are coupled by the server (`resolveResolutionColumnCoupling`), against the ticket as it is stored; the client's copy of that rule (`effectiveTicketChanges` in `src/lib/ticket-coupling.ts`) is only for what the board shows meanwhile and for the undo entry, and the board then takes over the column, resolution and `resolvedAt` of the server's answer (`applyServerCoupling` in `src/lib/actions/server-coupling.ts`). Never send `resolvedAt` with an edit. Demo mode has no server: `DemoDataProvider.updateTicket` applies the same coupling and the placement rule to the stored ticket.
- **Soft deletes**: Users have `isActive` flag instead of hard deletion.
- **Permanent user deletion**: "Delete my account" and the admin's permanent delete both call `deleteUserAccount()` (`src/lib/account-deletion.ts`): one transaction that either deletes everything or refuses with a reason (last active system admin, only owner of a project, user not found). Both refusals are decided under a row lock, so requests that arrive together are taken one at a time: `lockActiveSystemAdmins()` (`src/lib/system-admins.ts`), which the admin PATCH and soft delete take too before they demote or disable an admin, and `lockProjectMemberships()` (`src/lib/project-owners.ts`) on the memberships of the projects the user owns, which a change of a member's role and the removal of a member take too (after the project lock), so an Owner deleting their account while the other Owner steps down or leaves cannot leave the project without one. The deletion also clears the user's id from `SystemSettings.updatedBy` and deletes invitations sent to the account's email address. A sole owner is refused with `400 { error, projectKeys }` whether or not the project has other members. The avatar file is removed after the transaction commits (`removeAvatarFile()`, through `getFileStorage()`). `DELETE /api/admin/users` deletes several users in one confirmed request (a 2FA code confirms one request) and reports each outcome. What happens to each related row is the `onDelete` rule of its relation: the user's own records cascade (memberships, watchers, edit history, chat, agents, tokens), shared content stays with the reference set to null (comments, tickets reported or assigned, activity, attachments, completed sprints, sent invitations). Every relation that points at `User` must declare `onDelete: Cascade` or `SetNull`; `src/app/api/me/__tests__/account-deletion.db.test.ts` reads the relations from the schema and fails for one that has no rule or no fixture.
- **File storage abstraction**: `FileStorage` interface (`src/lib/file-storage.ts`) with `FilesystemStorage` (production) and `InMemoryStorage` (testing). Storage instance managed via `src/lib/upload-storage.ts` with `getFileStorage()`/`setFileStorage()` for test injection.
- **Upload security**: SVG files blocked (XSS risk via embedded scripts). Allowed types: JPEG, PNG, GIF, WebP, MP4, WebM, OGG, QuickTime, PDF, Word, Excel, TXT, CSV.
- **Attachments point at stored uploads only**: `POST .../attachments` takes the `filename` that `POST /api/upload` answered with and nothing else about the file. The server finds the file in its storage (`findStoredUpload()` in `src/lib/stored-uploads.ts`: a single name directly in the uploads directory, never a path or an external URL) and records the size and type of what it finds; a stored file can be attached once, and a name listed twice in one request is refused before any file is looked up (the answer does not depend on whether the file exists). The file must belong to the ticket's project, or to no project and have been uploaded by the caller (`claimUploadsToAttach()` in `src/lib/upload-access.ts`, called by `attachUploads()` in the attaching transaction); any other file gets the answer of a name that matches no file. A ticket created with files gets them in the transaction that creates it: `POST /tickets` takes `attachments: [{ filename }]` (the uploads the create dialog made) and `createTicket()` attaches them through the same two functions as `POST .../attachments` (`resolveUploads()`, `attachUploads()` in `src/lib/ticket-attachments.ts`), so there is a ticket with all its files or no ticket, and it asks for the same right to edit the ticket (`requireAttachmentAdd`); the batch create refuses files. Removing an attachment deletes the row and keeps the file, so undo and ticket restore still find it (see "Unreferenced uploads are deleted"). The row's `filename` is display text: the name the user gave the file (`originalName` in the request, cleaned by `attachmentDisplayName()`: no path, no control or text-direction characters, at most 255 characters, an extension that matches the type the file is served as). The file is always found by the row's `url`; never locate a file by `Attachment.filename`.
- **Attachment permissions** (`src/lib/attachment-permissions.ts`): changing a ticket's attachments needs the right to edit that ticket, like its fields and links. Attach: `tickets.manage_any`, or `tickets.manage_own` on the user's own ticket. Remove: the same for a file the user attached; `attachments.manage_any` removes any. Undo of a removal (`.../attachments/restore`) checks what the removal checked, again. Reading needs membership only.
- **Server-owned ticket fields**: `resolvedAt` is set by the server when the resolution changes and is ignored in a PATCH body. Creating, changing or removing a ticket link needs the right to edit the ticket in the path (`requireTicketPermission(..., 'edit')`), like PATCH on that ticket; the ticket at the other end only has to be in the same project.
- **Upload access**: Uploaded files are not public. `/uploads/*` is rewritten (`next.config.ts`, before static files) to `src/app/api/uploads/[...path]/route.ts`. Avatars and branding are served to anyone; any other file only to a session or MCP API key whose user can see the file's project (`canReadUpload()` in `src/lib/upload-access.ts`: one lookup in the `Upload` table, `visibleProjectsWhere`). No credentials: 401. Not allowed or missing: the same 404. `POST /api/upload` writes the `Upload` row from the `projectId` form field (membership required); every client upload must send it (`FileUpload` `projectKey` prop, `UploadProjectContext`). A file belongs to one project: an Attachment row or a pasted URL elsewhere grants nothing, and `moveTicketUploads()` moves a ticket's files with it. No project: uploader only, until the uploader attaches it or saves a description or comment that embeds it, which gives it to the ticket's project (`claimUploadsToAttach()`, `claimEmbeddedUploads()`; call the latter wherever such text is saved; `insertTickets()` does it for every created or pasted ticket). No row: system admins only. The text stores `/uploads/<name>` without the base path; the viewer and the editor add it when they show the image (`displayImageUrl()` in `src/lib/image-url.ts`), and the image dialog accepts only what `parseImageUrl()` accepts. `/uploads/*` is sent with `X-Frame-Options: SAMEORIGIN` (the PDF preview embeds it); every other path with `DENY`. Never serve `public/uploads` any other way (`next/image` local patterns are disabled for that reason).
- **Unreferenced uploads are deleted** (`src/lib/upload-sweep.ts`): a stored file goes, with its `Upload` row, once nothing has referred to it for 7 days (`UPLOAD_GRACE_PERIOD_MS`, much longer than an undo token lives): no attachment in any project and no stored text with its address, ticket history included. Until then it is served as before. Files without a row, avatars and branding are never touched, nor is the row of a file this server does not have. `Upload.unreferencedSince` is set by a sweep that finds the file unreferenced and deleted on by a later one; it is not exported. Code that writes a reference to a file calls `keepUploads()` (`src/lib/upload-access.ts`; `claimUploadsToAttach()` and `claimEmbeddedUploads()` do) in the same transaction, before it checks that the file is there: that sets the date back to null and takes the row lock that serialises it with the sweep. A new text or JSON column goes into `UPLOAD_TEXT_COLUMNS` or on the test's list of columns that cannot hold an address (`src/lib/__tests__/upload-sweep.db.test.ts` fails until it does). There is no scheduler: `sweepUploadsIfDue()` runs after `GET /api/auth/session` (every open tab) and `POST /api/upload`, at most once an hour per process. Deleted files are logged with `console.info` (`logger.info` is silent in production).
- **Deleted users keep their name on what they wrote** (`src/lib/deleted-users.ts`): in the same transaction, `deleteUserAccount(userId, actingUserId)` writes one `DeletedUser` row (id the user had, name, username, email, avatar colour, joined/deleted dates, the deleting admin's name or null for the user) and marks the rows that pointed at the user with that id: `Comment.deletedAuthorId`, `TicketActivity.deletedUserId`, `Ticket.deletedCreatorId`, `Attachment.deletedUploaderId`, `Sprint.deletedCompletedById`. These are plain columns, not relations (the user is gone and the record can be erased), written with raw SQL so `updatedAt` does not move. The name is read through the record, never copied: comment, activity and ticket GET routes add `deletedAuthor` / `deletedUser` / `deletedCreator` as `{ id, name }` with one batched lookup (`loadDeletedUserNames()`), for every reader alike. Username, email and dates are returned by `GET /api/admin/deleted-users` only (system admins); do not add them to a project route. `DELETE /api/admin/deleted-users/[id]` (`requireReauth`) erases a record: the content then has `name: null` and reads "Deleted user". UI: `DeletedUserName` / `DeletedUserAvatar` (`src/components/common/deleted-user.tsx`: muted italic name with a dotted underline, `UserX` avatar, tooltip "Deleted user", with details for admins); plain text uses `deletedUserText()` ("Name (deleted user)"). A comment by a deleted user has no author who could edit it; `comments.manage_any` still applies. Usernames and emails of deleted accounts are free again. Restoring a ticket from an undo token attributes rows of users deleted since in the same way (`restoreTicketSnapshots()`).
- **Sprint numbers and names**: Every sprint gets a permanent per-project `number` from `Project.nextSprintNumber` (never reused). A blank name is stored as "Sprint N"; custom-named sprints show a muted "#N" via `SprintName`. Existing databases are numbered by `pnpm db:push` (runs `prisma/backfill-sprint-numbers.ts`).
- **Permanent ticket numbers**: A ticket key (PUNT-123) names one ticket forever. Numbers come from `Project.nextTicketNumber`, which only moves forward, so a deleted ticket leaves a gap and its number is never given to another ticket. Allocate only through `src/lib/ticket-number.ts` (it locks the project row and heals a counter that is behind the highest number in use); after inserting tickets with explicit numbers (import, seeds) call `syncTicketNumberCounter()`. Existing databases get their counters from `pnpm db:push` (runs `prisma/backfill-ticket-numbers.ts`, idempotent). The column must exist before the app starts: after pulling a version that adds it, run `pnpm db:push`.
- **Restoring deleted tickets (undo tokens)**: The server is the only source of what an undo restores. `DELETE /tickets/[ticketId]` snapshots the ticket and everything that hangs off it (`src/lib/ticket-snapshot.ts`) and answers with an `undoToken`: that snapshot, signed with a key derived from `AUTH_SECRET` and bound to the project, the deleting user and a 24 h expiry (`src/lib/undo-token.ts`). `POST /api/projects/[projectId]/tickets/restore` takes `{ undoTokens }` and nothing else, and writes the tickets back exactly (same id, number, timestamps, authors; comments, attachments, links, watchers, labels, sprint history, activity, edit history; subtasks re-attached), all or none. The ticket takes back the rank it had; if tickets were placed meanwhile, it goes back below the ticket it was below (`rankAboveId` in the snapshot; `src/lib/ticket-restore-rank.ts`, applied through `placeTickets()`), so no two tickets share a rank. Something the ticket referred to that was deleted meanwhile (label, sprint, parent, user, column) is left out and reported in `notes`, never a reason to refuse; a number or id in use is refused with 409, never renumbered. 400 = not a valid token, 403 = another user's or project's, 410 = expired, already used, or made by another version of the app. A token works once: its id is recorded in the transaction that restores (`claimUndoTokens()` in `src/lib/undo-token-store.ts`, rows in the `RateLimit` table under the endpoint `undo-token/used`, kept until the token expires), so a token replayed after the ticket was deleted again is refused. Sent again while its ticket is still there (the first answer was lost), the request succeeds without writing and lists the ticket in `alreadyRestored`. A token also carries the version of what it holds (`TICKET_SNAPSHOT_VERSION`, `ACTIVITY_UNDO_VERSION`, `ATTACHMENT_UNDO_VERSION`) and one of another version is refused: when the shape of a snapshot changes (a column added to a snapshotted model counts), raise the version; a test that records the shape per version fails until you do. Undo of a delete, redo of a delete, undo/redo of paste and create all go through `src/lib/actions/restore-tickets.ts`, which keeps the tokens in the undo/redo entries. The undo stack is in memory only, so an undo does not survive a page reload. Never add an endpoint that re-creates rows (comments, activity, links) from a request body for the sake of undo; a model with a relation to `Ticket` must be added to `TICKET_SNAPSHOT_RELATIONS` (a test compares it with the schema). Activity undo tokens are claimed the same way, but only by the request that reverts the change (see "Undo takes the history it reverts"). Undo of removing an attachment works like the ticket restore: `DELETE .../attachments/[attachmentId]` answers with an `undoToken` holding the row, and `POST .../attachments/restore` takes `{ undoTokens }` and puts the same rows back (same id, date, uploader); the client side is `src/lib/actions/attachment-undo.ts`. Demo mode keeps deleted tickets in memory and hands out its own tokens (`DemoDataProvider.restoreTickets`).
- **Batch ticket create**: `POST /api/projects/[projectId]/tickets/batch` creates up to 500 tickets in one transaction, all or nothing, numbered in request order. Paste uses it through `batchCreateTicketsAPI()` / `DataProvider.createTickets()`. It shares schema, validation and insert with the single-create route in `src/lib/ticket-create.ts`: change the rules there, never in one route. The one difference is opt-in: with `dropFormerMembers: true` (paste sends it) a ticket whose assignee or watcher is not a project member is created without that person and reported in `notes`, instead of failing the request (`withoutFormerMembers()`). On failure the client removes the optimistic rows and puts the undo/redo entry back (`discardFailedCreates()`).
- **Ticket positions**: `Ticket.order` is the ticket's rank in its project: unique in the project and 0..n-1 after every placement. A board column and a sprint/backlog section are both filters over that one order, so no two cards of a column (or rows of a sprint) can share a position. The rule lives in `src/lib/ticket-order.ts` (pure, shared by the board store and the server); on the server every write of `order`, and every column change, goes through `placeTickets()` in `src/lib/ticket-positions.ts`, in one transaction under the project row lock. Callers say where a ticket goes (`columnId`, `beforeTicketId`/`afterTicketId`, or an index) and never compute a position; a column change without a position lands at the bottom of the column. UI code uses the actions in `src/lib/actions/ticket-actions.ts` (`moveTickets`, `reorderTickets`, `rankTickets`), `src/lib/actions/card-drop.ts` (a drop on a board column), `src/lib/actions/section-move.ts` (a drop in the sprint/backlog tables) and `src/lib/actions/send-to-edge.ts` (Move > Top/Bottom: the top of the column on the board, the top of the named section in the tables) and never passes `order` to a ticket update (guard test: `src/__tests__/no-client-ticket-position-writes.test.ts`). A drop is planned in the lists the view SHOWS (`planCardDrop`/`landingPlacement` in `src/lib/board-drop.ts`, `planSectionDrop`/`dropIndexOver` in `src/lib/section-drop.ts`): everything dragged lands together at the drop position, in display order, next to a visible neighbour, so rows a filter hides keep their side of it. A row sent to another section (dragged, Move > Top/Bottom, or the context menu's Add to sprint / Remove from sprint) is ONE request: PATCH `/tickets` takes `sprintId` on a placement (`sendPlacements()` in `src/lib/actions/placement-request.ts`) and changes the sprint, the sprint history, the rank and the activity entries in one transaction, so the move happens whole or not at all; its undo and redo are one such request each. A table section sorted by a column header takes no drop position (a reorder is refused with a hint, a row from another section joins and keeps its rank); Move > Top/Bottom clears the sort in effect instead (`showManualOrder` in `src/lib/section-sort.ts`: with the unified sort that is the one sort all sections share). Ties left by older versions are repaired by the next placement in the project and by `pnpm db:push` (runs `prisma/backfill-ticket-order.ts`, idempotent, keeps the displayed order).
- **Claude Chat** (`src/lib/chat/`, `POST /api/chat`): each user picks a provider, their own Anthropic API key (`providers/anthropic.ts`) or the Claude CLI (`providers/claude-cli.ts`, which uses the CLI's default model).
  - The Anthropic provider calls one model, the constant `CHAT_MODEL`. Thinking cannot be switched off on it and counts towards `max_tokens`; effort is set explicitly. Sampling parameters, thinking budgets and forced `tool_choice` are refused with a 400. Server-side refusal fallback is on (`fallbacks: 'default'`, a beta).
  - The tool loop is bounded (`MAX_MODEL_REQUESTS`). `stop_reason` is checked before anything in the answer is used: tools run only at `tool_use`, text of a refused answer is not shown, and every other stop ends in a readable error. Within the loop the history only grows: the assistant's `content` goes back unchanged, empty thinking blocks included, and `system` and `tools` stay the same (the API refuses a thinking block when anything before it changed).
  - Across turns only text is sent back (`toModelMessages()`); thinking blocks and tool calls are not replayed. Why an answer failed is stored in `ChatMessage.metadata.error` and shown next to the text, never inside it, so the model does not read it as its own words.
  - Errors are mapped by the SDK's typed classes, never by message text, and the server's text is not shown. A used-up credit balance and a self-set spend limit can arrive as a plain 400, so that message names both.
  - The model writes a tool's input, so `executeTool()` checks it against `tool-input.ts` first; `tools.ts` (what the model is told) must match it (test).
  - Tests use a local fake of the Messages API (`providers/__tests__/fake-anthropic.ts`) that refuses what the model is documented to refuse. Point the SDK at it with `ANTHROPIC_BASE_URL`. When `CHAT_MODEL` changes, update the fake from Anthropic's migration guide.
- **Agent attribution**: Writes made with an agent's MCP API key record the agent as well as the owning user. `TicketActivity` and `Comment` carry `agentId`/`agentName` snapshot columns (not a relation: Agent rows are deleted on key rotation, and with their owner). Pass the `requireAuth()` user as the `agent` argument to the `src/lib/audit.ts` helpers; never take the agent from a request body. API responses expose `agent: { id, name } | null`; the UI shows "via <agent>" (`AgentVia`).
- **Sprint carryover**: Incomplete tickets can be moved to next sprint, backlog, or kept in completed sprint. Carryover tracking via isCarriedOver, carriedFromSprintId, carriedOverCount fields.

### PQL (Punt Query Language)

JQL-like query language for advanced ticket filtering. Access via `</>` icon in search bar.

**Syntax examples:**
```
priority = high AND type = bug
assignee IS EMPTY
storyPoints >= 5
created > -7d
(type = bug OR type = task) AND sprint IS NOT EMPTY
```

**Fields:** type, priority, status, assignee, reporter, sprint, labels, storyPoints, dueDate, created, updated, resolution, key, summary (alias: title), description

**Operators:** `=`, `!=`, `>`, `<`, `>=`, `<=`, `IN`, `NOT IN`, `IS EMPTY`, `IS NOT EMPTY`, `AND`, `OR`, `NOT`

**Relative dates:** `-7d` (days), `-2w` (weeks), `-1m` (months), `-1y` (years)

**Key files:** `src/lib/query-parser.ts`, `src/lib/query-evaluator.ts`

### File Organization

```
src/
├── app/           # Next.js pages + API routes
├── components/    # React components by domain (admin, board, backlog, sprints, tickets, table, ui)
├── stores/        # Zustand stores (board, backlog, undo, selection, ui, settings)
├── hooks/         # Custom hooks + React Query wrappers (queries/)
├── lib/           # Core utilities (auth, db, permissions, email, data-provider, actions)
└── types/         # Prisma re-exports + custom types
```

### Testing

Vitest + React Testing Library + MSW. Tests in `__tests__/` subdirectories. See `docs/TESTING.md` for detailed guide.

Coverage is enforced in CI via `pnpm test:ci` against a **ratchet floor** in `vitest.config.ts` (currently lines 67 / statements 66 / functions 65 / branches 52). The floor sits just below actual coverage and should only ever be raised, never lowered — bumping it up as coverage improves prevents backsliding. The aspirational target remains 80% global / 90% for stores/API/utils; the gap is tracked for follow-up work. Database tests run in a separate vitest project to prevent race conditions. Tests require a PostgreSQL test database (see `.env.test`; a machine with another test database URL sets `DATABASE_URL` in the gitignored `.env.test.local`, which is loaded first, instead of editing the tracked file).

### Security

**Authentication & Authorization:**
- Project IDOR protection: All `/api/projects/[projectId]` routes verify membership via granular permissions
- Password hashing: bcryptjs with 12 salt rounds
- JWT sessions in HTTP-only cookies
- Session invalidation on password change (passwordChangedAt field); the change, reset and admin-reset routes also emit `user.updated` with `sessionInvalidated` so open tabs sign out at once
- Enabling or disabling 2FA signs out the user's other sessions at once (a session opened with the password alone does not outlive the switch to 2FA) and keeps the acting one
- Sign-in attempts are rate limited at the sign-in callback itself, not only in the login form's pre-check routes
- Signing out revokes the session on the server: a copied session cookie, and a re-auth grant of that session, stop working at sign-out; other sessions of the user stay signed in
- `members.admin` cannot be used to gain a permission: its holder gives only permissions they hold, and changes only roles and members ranked below them
- Sensitive actions need the password again (and 2FA), checked by `requireReauth()`; no request field can waive it, wrong guesses are limited per user, and a re-auth grant is bound to user and session
- An admin password reset does not clear `totpLastUsedAt`: clearing it would let the current TOTP code be used a second time
- 2FA codes are single use: TOTP replay protection by time step, recovery codes consumed by compare-and-set; a malformed code is an invalid code (401), never an error
- Soft delete with `isActive` flag (disabled users can't login)
- There is always an active system administrator: demoting, disabling and deleting one are decided under the same lock (`lockActiveSystemAdmins()`)
- The only owner of a project cannot delete their account, nor be deleted by an admin
- Enabling 2FA needs the password (in the request or a `2fa-setup` grant) at both steps, so a borrowed session cannot bind an account to another authenticator
- Password reset tokens: SHA-256 hashed, rate limited per email+IP, constant-time responses to prevent enumeration

**Webhooks:**
- `POST /api/webhooks/github` is public. A push is processed only when signed with the project's webhook secret (HMAC SHA-256 of the raw body, constant-time compare), or when the project has no secret and `Project.acceptUnsignedWebhooks` is on (default off; Project Settings > Hooks; changed through the repository settings API with `project.settings`). A secret always wins over the opt-in
- Every rejected push gets the same 401 body: unknown repository, no secret, missing or wrong signature. Do not add answers that tell these apart
- Generated secrets are `puntwh_<32 hex>`; the prefix is never checked (older ones start with `whsec_`, which is Stripe's format). Test values must not match a provider's secret format: GitHub secret scanning reports them

**User directory** (`src/lib/user-directory.ts`):
- Other people's email addresses go to system admins only. `USER_SELECT_SUMMARY` has no `email`; member endpoints use `memberUserSelect(viewer)`. Do not add `email` to a select that reaches non-admins
- `GET available-users` answers `{ mode, users }`. System admins browse and search everything. Anyone else with `members.manage` gets `mode: 'exact'` and no users while registration is open (`isRegistrationOpen()` in `src/lib/registration.ts`, always true today: there is no registration switch), and a list without emails (no email search) when it is closed
- `POST members` takes `{ identifier, roleId }` (exact username or email, `equalsIgnoreCase`) or `{ userId, roleId }`. For non-admins a miss (unknown, disabled, or an email of an existing member) is one fixed 404 (`NO_SUCH_USER`), counted against the `projects/members/add` rate limit; successes are refunded
- Adding a member and changing a member's role apply one rank rule (`canAssignRole()`): with `members.manage`, only a role strictly below the actor's own (`Role.position`), except that an Owner may assign Owner; system admins may assign any role. The same rule (`canManageMember()`) decides whose role may be changed and who may be removed, so an Owner can demote or remove another Owner; role change and removal run under the project lock and refuse to leave a project without an Owner. The check runs before the person is looked up, so the answer (403) does not depend on whether the account exists. The Members tab and the add-member dialog offer only those roles (`assignableRoles()`); the server decides
- `members.admin` (roles, per-member permission overrides) is bounded the same way, by the rules in `src/lib/permissions/role-rank.ts` with the actor from `getRoleManager()` (`src/lib/permissions/check.ts`). A role is edited, deleted or moved only by someone ranked strictly above it, an Owner also the Owner role (`canManageRolePosition()`); a reorder must name every role once and moves roles only among the places below the actor (`canReorderRoles()`); a new role goes to the bottom; only an Owner resets the roles to the defaults. A permission is given, to a role or as an override, only by someone who holds it (`ungrantablePermissions()`: what the role or member already had may stay, anything may be removed). Overrides are changed only for a member ranked below (an Owner: any member) or for oneself, which by the second rule gains nothing. System admins are not bound. Refusals are 403 (with `permissions` naming what may not be given). The Owner role cannot be renamed or deleted, and no other role may be called "Owner" in any case: Owners are the members of the role with that name. `RolesTab` offers what the server accepts (`useRoleManager()`, `lockedPermissions` on `RoleEditorPanel`/`PermissionGrid`); there is no overrides editor in the UI
- **Changes of roles and members are decided and written under the project's lock**: role create, edit, delete, reorder and reset, and member add, change and removal run in `changeUnderProjectLock()` (`src/lib/permissions/locked-change.ts`). Inside it, read everything the decision depends on through `tx`: `requirePermission()`, `getRoleManager()`, `canAssignRole()`, `canManageMember()` and `getEffectivePermissions()` take it as their last argument. A refusal is a `NextResponse` returned from the callback. A change that can end an Owner's role or membership also asks `keepsAnOwner()` (`src/lib/project-owners.ts`); the undo of "Make admin" (`revertMemberships`) does, leaves the last Owner their role and names the projects in `ownedProjectsKept`. Lock order: project(s), sorted, then memberships; never the other way round. `src/__tests__/utils/interleave.ts` (`requestDuringChange()`) tests a request that meets a change
- **Default roles** (`src/lib/permissions/default-role-settings.ts`, pure, server and client): `parseDefaultRoleSettings()` is the only reader of `SystemSettings.defaultRolePermissions`. What it returns can always be written as a project's roles: an "Owner" first with every permission (a stored rename is ignored), unique names, positions 0..n-1. `matchDefaultRoles()` says which role of a project is which built-in one, by name and never by position; "Reset to defaults" and `RolesTab` both use it. A project is created with its roles and first Owner in one transaction. Projects whose Owner role was renamed by an earlier version get the name back from `repairOwnerRoles()` (`pnpm db:push`, and after an import); a project in which no role can be told to be it is reported, not guessed

**Input Validation:**
- Open redirect prevention: `callbackUrl` validated via `getSafeRedirectUrl()` - only relative paths allowed
- Rate limiting: Database-backed; per user id on authenticated routes, client fingerprinting when `TRUST_PROXY=false` on the others
- Unique-constraint races: a route that checks "already exists?" and then writes must also handle the write failing with Prisma `P2002` (two requests can both pass the check). Wrap that one write in `uniqueConflictToNull()` (`src/lib/api-utils.ts`) and answer as the pre-check does (register, admin user create, project key, label/role names, members, ticket links, email changes do)
- Zod schemas on all API payloads
- Username validation: 3-30 chars, alphanumeric/dash/underscore, Unicode NFC normalization

**File Upload:**
- Uploaded files are served only to people who can see their project (see "Upload access" under Key Patterns); avatars and branding are public
- Private files: `Cache-Control: private, no-cache` + ETag (access is rechecked on every use), `nosniff`, inline only for images/video/PDF, everything else `attachment`
- SVG blocked (XSS via embedded scripts)
- File type whitelist + size limits per type (configurable via SystemSettings)
- Content must match the declared type (`checkUploadContent`): image, video, PDF and Office uploads need that type's magic bytes; TXT/CSV are refused when identified as another format or when they begin like an HTML, SVG or XML document; a file that only begins with a short signature (`BM`, `MZ`, `ID3`, `CWS`, `%!`) and decodes as text is accepted as text. A real file with the wrong label (a WebP named `.jpg`) is stored and served as the allowed type its content is identified as
- Avatars and non-SVG logos must be JPEG, PNG, GIF or WebP by magic bytes (`sniffRasterImageType`) before they reach sharp
- Unique filenames generated server-side (timestamp + random)
- Avatar images: resize, metadata stripping, WebP conversion
- Max 20 attachments per ticket (configurable)
- A multi-file `POST /api/upload` is all-or-nothing: every file is validated before any is written, and a failed write removes the files already written
- Backups: an export with files contains every recorded upload of the exported projects (attachments and images embedded in descriptions and comments) and the `Upload` rows; an import restores both (a backup without `uploads` gets rows from the backfill). Import writes a file only below the uploads directory, under a stored-upload name (attachments, embedded images), in `avatars/`, or as the custom logo in `branding/` under a name the logo route gives (`logo-<time>.webp|svg`); a row of the backup that names any other path is skipped and listed in `files.rejectedFiles`. Export reads only such paths too. What is written is decided by the rows of the backup (`restoreFiles()` in `src/lib/database-import.ts`), never by the names of the ZIP's entries: an entry no row names is ignored, neither written nor listed
- The custom logo (`SystemSettings.logoUrl`) is in every ZIP export. On import, a logo that is neither in the backup (JSON backups, ZIPs of earlier versions) nor on the server resets the setting to the default logo (`files.logoMissing`) instead of leaving it pointing at nothing
- A backup holds password hashes, email addresses, API keys, webhook secrets and 2FA data. The export form (Admin > Database) says so and asks for an encryption password by default; a plain export has to be chosen ("Export without encryption") and is not offered while an account has 2FA. The API is unchanged: `password` is optional there, except with 2FA accounts. The password encrypts `backup.json` only; files in the ZIP are stored as they are
- A backup file that is not whole is a 400, not a 500: `parseExportFile()` answers `DAMAGED_BACKUP` for a ZIP without its end record, with data after it, or with an entry that fails its checksum (every entry is checked before anything is replaced), and `EMPTY_BACKUP` for an empty file. Import, preview and the first-run import all go through it
- Every Prisma model is exported, imported and wiped, or listed with a reason in `src/lib/__tests__/backup-model-coverage.test.ts`, which reads the models from the schema: a new model fails it until you decide. Both wipes name every table themselves (the `Upload` rows have no cascade)
- The import restores a ticket's links in second passes (parent, labels, `createdByAgentId` once the agents exist) and writes `updatedAt` with each, so an imported ticket keeps its date. After the transaction it runs `ensureCustomIndexes()`

**Client-side:**
- localStorage validation during hydration prevents crashes from corrupted data

### Utility Modules

| Module | Purpose |
|--------|---------|
| `src/lib/api-utils.ts` | API response helpers (`handleApiError`, `validationError`, `notFoundError`, `rateLimitExceeded`), unique-constraint races (`isUniqueConstraintError`, `uniqueConflictToNull`), rows deleted before a write (`isRecordNotFoundError`: `handleApiError` answers Prisma `P2025` with 404, or with 400 when it is a connected row that is missing, see `missingRelatedRecord`; a row named by a scalar id that is gone fails with `P2003` and is answered with 400 naming it, see `missingReferencedRecord`, which reads the constraint name from `meta.driverAdapterError.cause.constraint.index`) |
| `src/lib/http-error.ts` | `HttpError` (an error with the response status). Throw it from a `queryFn` so `shouldRetryQuery()` can skip retries for 4xx |
| `src/lib/api-errors.ts` | Typed errors thrown by the auth helpers (`UnauthorizedError` 401, `ForbiddenError` 403, `NotFoundError` 404); `handleApiError` maps them |
| `src/lib/loggable-error.ts` | `loggableError()`: a caught error, fit for the server log. The message of a Prisma, PostgreSQL or JSON syntax error quotes the query, row or input, so only name, code, model, constraint and stack frames remain. `logger` and `handleApiError` apply it; `isDatabaseError()` |
| `src/lib/temp-id.ts` | Optimistic placeholder ids: `isTempId()`, `areServerIds()` for a query's `enabled` |
| `src/lib/reauth.ts` | `requireReauth()` (password + 2FA + rate limit + grant), `issueReauthGrant()`; client side in `src/lib/reauth-client.ts`, `src/hooks/use-reauth-gate.ts`, `src/lib/admin-user-requests.ts` |
| `src/lib/base-path.ts` | Subpath deployment support: `withBasePath()`, `apiFetch()` (also reports 401s, see `setUnauthorizedListener()`), `assetUrl()`. Client code must reach the API through `apiFetch()`, never a bare `fetch()` (enforced by `src/__tests__/no-bare-fetch.test.ts`) |
| `src/lib/session-expiry.ts` | `handleUnauthorizedResponse()`, `signOutToLogin()`: send a tab whose session was rejected to the login page. `logOut()`: user-initiated sign-out |
| `src/lib/project-cache.ts` | `pruneProjectCaches()` / `forgetProjects()` / `clearProjectCaches()`: drop a project's data (localStorage board, React Query results, ticket and member undo entries) when it leaves the user's list (`useProjects`), is deleted in this tab, or the session ends. A new kind of per-project query key belongs in its `PROJECT_QUERY_KEYS` table (where the key carries the project) |
| `src/lib/prisma-selects.ts` | Shared select clauses, `transformTicket()` |
| `src/lib/ticket-create.ts` | `createTicket()`: validation, insert, activity entry and `ticket.created` event for one ticket. Used by POST tickets and the chat tool `create_ticket`; do not create tickets around it |
| `src/lib/ticket-update.ts` | `updateTicket()` with `findTicketForUpdate()` and `updateTicketSchema`: the checks, resolution/status coupling, placement, watchers, sprint history, activity entries (also on blocked tickets) and event for a change of one ticket. Used by PATCH tickets/[ticketId], the chat tool `update_ticket`, the git hook and the GitHub webhook (the last two through `moveTicketToStatus()`; the webhook passes no user, so its activity entries have no author); do not write ticket fields around it (the caller checks `requireTicketPermission` first) |
| `src/lib/project-visibility.ts` | `visibleProjectsWhere(user)`: Prisma filter for the projects a user can see (members; system admins see all). Use it for any query that reads across projects |
| `src/lib/upload-content.ts` | `checkUploadContent()`: attachment content must match its declared MIME type; returns the type to store the file as (a real file under a wrong label is stored as what it is; text that only begins like a signature, "GIF89a is...", stays text) |
| `src/lib/serve-upload.ts` | Request-time serving of `public/uploads` with range requests, ETag/304 and Content-Disposition (used by `src/app/api/uploads/[...path]/route.ts`, which decides who may read) |
| `src/lib/upload-access.ts` | Who may read an uploaded file, and which project it belongs to: `canReadUpload()`, `recordUploads()`, `claimUploadsToAttach()`, `claimEmbeddedUploads()`, `keepUploads()`, `moveTicketUploads()` |
| `src/lib/upload-sweep.ts` | `sweepUploads()` deletes files nothing has referred to for a week, `sweepUploadsIfDue()` runs it after a request at most hourly, `UPLOAD_TEXT_COLUMNS` |
| `src/lib/image-url.ts` | Images in descriptions and comments: `parseImageUrl()` (what the image dialog accepts), `displayImageUrl()` (base path added at render time) |
| `src/lib/backup-files.ts` | `backupFileSegments()`: the only place a file path in a backup (or a row that names one) is turned into a path below the uploads directory (kinds: `upload`, `avatar`, `logo`) |
| `src/lib/export-estimate.ts` | `estimatedExportSize()`: the size the export form shows, from the server's estimate (attachments, embedded images, files of no project, logo) |
| `src/lib/upload-paths.ts` | Pure helpers: public upload folders, stored-file name check, `extractUploadPaths()` from text |
| `src/lib/upload-backfill.ts` | `backfillUploadRecords()` for files that predate the `Upload` table (also run by database import) |
| `src/lib/user-directory.ts` | Who sees other accounts: `directoryModeFor()`, `memberUserSelect()`, `findUserToAdd()` |
| `src/lib/chat/anthropic-key.ts` | The stored Anthropic API key: `encryptAnthropicKey()`, `readAnthropicKey()`, `encryptStoredAnthropicKeys()` |
| `src/lib/registration.ts` | `isRegistrationOpen()` (always true: no registration switch yet) |
| `src/lib/account-deletion.ts` | `deleteUserAccount()`: permanent user deletion in one transaction, `accountDeletionRefused()` |
| `src/lib/deleted-users.ts` | Records of deleted accounts: `recordDeletedUser()`, `loadDeletedUserNames()`, `withDeletedAuthor()`, `withDeletedCreators()`; labels in `src/lib/deleted-user-label.ts` |
| `src/lib/session-revocation.ts` | Signed-out sessions: `revokeSession()`, `sessionIdentityOf()`; the record the jwt callback rejects a session for |
| `src/lib/session-user.ts` | `loadSessionUser()`: the one read of the jwt callback (user + whether the session is revoked) |
| `src/lib/session-lifetime.ts` | `SESSION_MAX_AGE_SECONDS`, `SESSION_REFETCH_INTERVAL_SECONDS` (no imports: server and client) |
| `src/lib/project-owners.ts` | `keepsAnOwner()`, `lockProjectMemberships()`, `OWNER_ROLE`: the check that a project keeps an Owner, and the lock it takes |
| `src/lib/case-insensitive.ts` | `equalsIgnoreCase()`, `containsIgnoreCase()`: case-insensitive match and search with LIKE wildcards escaped |
| `src/lib/session-renewal.ts` | `updateUserAndEndOtherSessions()`, `isSessionCurrent()`, the renewal scope the jwt callback reads |
| `src/lib/after-response.ts` | `afterResponse()`: run a task (an SSE notice) once the response has been sent |
| `src/lib/agent-attribution.ts` | `toAgentSummary()`, `withAgentSummary()`, `loadLiveAgentNames()` for activity/comment responses |
| `src/lib/sprint-utils.ts` | `resolveSprintName()`, `getSprintNumberLabel()`, `alignSprintWindow()`, `isCompletedColumn()` |
| `src/lib/sprint-number.ts` | Permanent per-project sprint numbers: `allocateSprintNumber()`, `backfillSprintNumbers()` |
| `src/lib/ticket-number.ts` | Permanent per-project ticket numbers and the rank of a new ticket: `allocateTicketNumberAndOrder()`, `allocateTicketNumbers()`, `claimTicketNumbers()` (restore), `syncTicketNumberCounter()`, `retireTicketNumber()`, `backfillTicketNumberCounters()`. Locks the project row; use it for every allocation, never `max + 1` on its own |
| `src/lib/ticket-create.ts` | Server-side ticket creation shared by the single and batch create routes: `createTicketSchema`, `batchCreateTicketsSchema`, `validateTicketCreate()`, `insertTickets()`, `withoutFormerMembers()` (paste) |
| `src/lib/board-drop.ts`, `src/lib/section-drop.ts` | What a drop asks for (pure): `planCardDrop()`, `landingPlacement()`, `inListOrder()` for a board column; `planSectionDrop()`, `dropIndexOver()`, `sectionKey()` for a table section |
| `src/lib/section-sort.ts` | The sort a table section shows: `effectiveSectionSort()`, `showManualOrder()` |
| `src/lib/ticket-coupling.ts` | The client's copy of the resolution/status coupling (pure): `effectiveTicketChanges()` |
| `src/lib/ticket-order.ts` | The ticket position rule (pure): `applyPlacements()`, `compareTicketRank()`, `placementAtIndex()`, `neighbourInList()`, `edgePlacement()` |
| `src/lib/ticket-positions.ts` | Server side of the rule: `placeTickets()` (the only writer of `Ticket.order`), `repairTicketOrders()` |
| `src/lib/ticket-snapshot.ts` | What undo of a ticket delete restores: `captureTicketSnapshot()`, `restoreTicketSnapshots()`, `TICKET_SNAPSHOT_RELATIONS`, `TICKET_SNAPSHOT_VERSION` |
| `src/lib/ticket-restore-rank.ts` | Where a restored ticket sits (pure, shared with demo mode): `restoredRankPlacements()`, `rankAboveOf()` |
| `src/lib/undo-token.ts` | Server-signed undo tokens: `issueUndoToken()`, `verifyUndoToken()` (checks signature, owner, expiry and data version; returns the token id), `UndoTokenError` (400/403/410) |
| `src/lib/undo-token-store.ts` | `claimUndoTokens()`: records token ids as used, inside the transaction that acts on them, and says which were used before |
| `src/lib/activity-undo.ts` | Undo that takes its history with it: `issueActivityUndoToken()`, `verifyActivityUndoTokens()`, `takeBackActivity()` (in the transaction of the reverting request) |
| `src/lib/ticket-attachments.ts` | Attaching uploads to a ticket, shared by `POST .../attachments` and the creation of a ticket with files: `resolveUploads()`, `attachUploads()` |
| `src/lib/stored-uploads.ts` | `findStoredUpload()`, `storedUploadName()`, `attachmentMediaType()`, `attachmentDisplayName()`: the files `POST /api/upload` stored, as the only thing an attachment may point at, and the name an attachment is shown under |
| `src/lib/attachment-permissions.ts` | `requireAttachmentAdd()`, `requireAttachmentRemoval()`: who may change a ticket's attachments |
| `src/lib/system-settings.ts` | Upload config, branding settings |
| `src/lib/permissions/` | RBAC with 14 permissions across 7 categories. Role rank (`Role.position`, 0 highest): `canAssignRole()` / `canAssignRolePosition()` (`role-rank.ts`, shared with the role pickers); the bounds of `members.admin`: `getRoleManager()`, `canManageRolePosition()`, `ungrantablePermissions()`, `canReorderRoles()` |
| `src/lib/email/` | Multi-provider email (SMTP, Resend, Console). A provider never throws: `send()` answers `{ success, error }` with an `EmailFailureCause` and logs the server's text through `logEmailFailure()` (`failure.ts`: credentials, addresses and link tokens removed). Only the admin's test email shows the cause; every other route answers the same whether mail was sent or not, and forgot-password sends after its response (`afterResponse()`), so neither the answer nor its time tells that an account exists. The console provider is for development: in production it refuses (`development_only`) and prints nothing, and `isEmailEnabled()`/`isEmailFeatureEnabled()` answer as if email were off, so nothing waits for its mail. Tests use `src/__tests__/utils/fake-smtp.ts`, never a real server |
| `src/lib/public-url.ts` | The public address of the deployment: `getPublicUrl()` (with base path, for links in emails; `getAppUrl()` is the same), `configuredOrigin()` (origin only, no default). Reads `AUTH_URL`, `NEXTAUTH_URL`, `NEXT_PUBLIC_APP_URL` in that order, empty = not set, path ignored. Never build a link for an email from a request's host |
| `src/lib/actions/` | Unified actions with optimistic updates and undo support |

### MCP Server

PUNT includes an MCP server for conversational ticket management. See `mcp/README.md` for full documentation.

**Key points:**
- Calls API endpoints only (it has no database client; `src/lib/__tests__/mcp-api-only.test.ts` keeps it that way), for real-time SSE updates and the server's permission checks
- A label, column or sprint named to a tool is found by `mcp/src/resolve-name.ts` only: the exact name ignoring case, else the one name it is a part of, else an error that lists the candidates and changes nothing; an empty name matches nothing; `#5` names a sprint by its number. Filters use `itemsNamed()` and may match several
- A person named on a ticket (assignee, reporter) is looked up among the project's members, which any member's key can read
- The API decides what a key's user may see: member tools show email addresses and the full user list only with a system admin's key; `add_member` takes an exact username or email address
- Ticket keys are read by `parseTicketKey()` (`mcp/src/utils.ts`) only, which accepts the project keys the app accepts (any 1 to 10 characters); `mcp/src/api-client.ts` encodes the key in every URL (guard: `src/lib/__tests__/mcp-ticket-key.test.ts`)
- `update_label` changes the label in place (PATCH `labels/[labelId]`), never by delete and create: the label stays on its tickets
- `add_attachment` uploads for the ticket's project; file URLs need a session or `X-MCP-API-Key`
- Per-user API keys via **Profile > MCP API Key** in web UI
- 52 tools across tickets, activity, comments, links, projects, sprints, members, labels, columns, attachments, repository, account

**Querying conventions:**
- All tickets in scope by default (not just To Do/backlog)
- State which filters were used so user knows what was included/excluded
- When auditing tickets, query all columns and statuses

**Code conventions:**
- Use `??` (nullish coalescing), not `||` for values where `0`/`false`/`""` are valid
- Parallel subagents must use git worktrees (see `mcp/README.md`)

### Repository Integration

Per-project repository configuration for AI agent context. Configure in **Project Settings > Repository/Agents tabs**.

**Branch template variables:** `{type}`, `{key}`, `{number}`, `{slug}`, `{project}`

**MCP tools:** `get_repo_context`, `get_branch_name`

### Workflow Conventions

**Ticket filing vs. implementation:**

When a user asks to "file a ticket", "add a ticket", or "create a ticket", create the ticket and stop. Do not assume the user wants immediate implementation. Filing a ticket is a planning action, not a request to start work.

| User says | Action |
|-----------|--------|
| "File a ticket for X" / "Add a ticket for X" / "Create a ticket for X" | Create the ticket only. Do not implement. |
| "Work on PUNT-X" / "Implement PUNT-X" / "Tackle PUNT-X" | Implement the ticket. |
| "File a ticket and start working on it" / "Create PUNT-X and implement it" | Create the ticket, then implement. |

**When in doubt, ask.** If the user's intent is ambiguous, clarify before proceeding. User preferences expressed during the conversation override these defaults.

### Branch & PR Naming Convention

**Branch names:** `type/punt-N-short-description`
- Examples: `fix/punt-50-context-menu-click-passthrough`, `feat/punt-12-sprint-planning`, `docs/punt-51-branch-pr-naming-convention`
- Types: `feat`, `fix`, `refactor`, `docs`, `test`, `chore`

**PR titles:** Include the ticket key in the title.
- Format: `type(scope): description (PUNT-N)`
- Examples: `fix(board): resolve context menu click passthrough (PUNT-50)`, `feat(sprints): add sprint planning view (PUNT-12)`

**Commit messages:** Same convention as PR titles when tied to a ticket.

**Branch cleanup after merge:** GitHub is configured to auto-delete remote branches when a PR is merged (`delete_branch_on_merge` enabled). After merging, clean up the local branch:
```bash
git checkout main && git pull && git branch -d <branch-name>
```

**PR merging:** Do NOT merge PRs without explicitly asking the user first. Always present the PR for review and wait for approval before merging.

### Debugging

- Logger: `logger.debug()`, `logger.info()`, `logger.warn()`, `logger.error()`, `logger.measure()`
- `warn` and `error` are always written, in production too, and end up in the server log: never pass them a secret or personal data (an email address, a username, the name of an uploaded file). `debug`, `info` and `performance` are for development only (`NEXT_PUBLIC_DEBUG=true`/`false` switches them outside production)
- Never give `console` a caught error or a request's data as it is in server code: write `console.error('Failed to x:', loggableError(error))`, and of an update the names of its fields only. `src/lib/__tests__/loggable-error.test.ts` scans `src/app/api` and `src/lib` for a raw error
- Window globals in dev: `window.boardStore`, `window.undoStore`

### Deployment

Railway config in `railway.toml`. Node.js >= 22.22.1 required (enforced in `package.json` and `.node-version`). Requires PostgreSQL 16+.

**Guided installer:** `pnpm run setup` walks through PostgreSQL detection, database creation, `.env` configuration, Prisma setup, and admin user creation. Also supports a demo mode path (no database). `scripts/setup.ts` is only the terminal side; every decision is a pure function in `scripts/installer/` with tests in `scripts/installer/__tests__/` (part of `pnpm test`). Rules to keep when changing it:
- Anything that runs with `sudo` or changes the system (installing PostgreSQL, `sudo -u postgres psql`, `pg_hba.conf`) goes through the privilege gate (`createPrivilegeGate()` in `scripts/installer/privilege.ts`): it prints the exact commands, needs an explicit yes (default no), and runs only the commands it showed. Express setup never asks and never runs them: it prints them and the run ends as "Setup Not Finished" (exit code 1). Never call `sudo` outside the gate, and never let `setAutoAccept` answer for it.
- What the role can do itself is done over its own connection with no privilege (`psqlAsRole()`): sign-in check, database check, `CREATE DATABASE`. `decideDatabaseStep()` (`plan.ts`) decides from the sign-in error (`classifyConnectionError()`) whether the superuser is needed at all; never for a remote host.
- An existing `.env` is never replaced. `planEnvFile()` (`env-file.ts`) edits the installer's own keys in place (`DATABASE_URL`, `NEXT_PUBLIC_DEMO_MODE`; `AUTH_SECRET` only when there is none; `AUTH_TRUST_HOST=true` in a full install only when there is no active `AUTH_TRUST_HOST`, `AUTH_URL` or `NEXTAUTH_URL` line, because `pnpm start` signs nobody in without it) and `decideEnvUpdate()` says whether to ask. A re-run offers the database settings already in `.env` (`reusableDatabaseSettings()`). `AUTH_SECRET` is never regenerated: TOTP secrets are encrypted with a key derived from it.
- The database URL is built by `buildDatabaseUrl()` (user, password and database percent-encoded).
- The tracked `.env.test` is never written. A test database with another URL goes to `.env.test.local` (gitignored), which `vitest.config.ts` loads first.
- The hidden password prompt handles input per character (`feedHiddenInput()` in `input.ts`), so a pasted line with its Enter works.
- Script paths come from `fileURLToPath(import.meta.url)`, never `new URL(...).pathname` (percent-encoded: breaks in a checkout path with a space). `scripts/installer/__tests__/paths.test.ts` checks `scripts/`, `prisma/`, `mcp/src` and the root config files.

**Prerequisites:** PostgreSQL 16+. Set `DATABASE_URL` in `.env` to your PostgreSQL connection string.

**Single process only:** run one server process/replica. Real-time events, the open-stream registry (`closeUserStreams` on revoke) and the stream limits live in memory in `src/lib/events.ts`, so a second process would miss events and keep revoked streams open; there is no shared bus (see "Run a Single Process" in `docs-site/docs/deployment/overview.md`).

Demo mode env vars: `NEXT_PUBLIC_DEMO_MODE=true`, `AUTH_SECRET`, `AUTH_TRUST_HOST=true`

**Subpath deployment:** Set `NEXT_PUBLIC_BASE_PATH=/punt` to serve at a subpath (e.g., `example.com/punt`). MCP credentials must include the full URL with basePath.

### Releasing

`main` takes commits only through a pull request, so a release takes two runs, both on an up-to-date `main`:

```bash
pnpm release patch   # 0.1.0 -> 0.1.1 (or minor, major, an explicit version)
# open the pull request it names, merge it once CI has passed, git pull, then:
pnpm release tag
```

The first puts the new version in `package.json` on the branch `chore/release-v<version>` and pushes it. The second tags the commit on `main` with the version in its `package.json` and pushes the tag. GitHub Actions then runs lint/tests, builds, and creates the release.
