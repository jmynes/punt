# PUNT MCP Server

MCP (Model Context Protocol) server for conversational ticket management with PUNT.

## Overview

The MCP server enables AI assistants like Claude to manage tickets, projects, sprints, and more through natural language. It calls PUNT's API endpoints (not direct database access), ensuring:

- **Real-time SSE updates**: Changes made via MCP appear instantly in the UI without refresh
- **Per-user authentication**: Each user generates their own API key
- **Consistent permissions**: MCP requests use the same authorization as the web UI

Every tool goes through the API: the server has no database client and needs no `DATABASE_URL`, so it works against a PUNT on another machine with nothing but the URL and a key.

## Quick Start

```bash
# Install dependencies (first time only)
cd mcp && pnpm install

# Run the server
pnpm --dir mcp exec tsx src/index.ts
```

## Authentication

1. Generate an API key in the PUNT web UI: **Profile > MCP API Key**
2. Store the key in your credentials file (see [Credentials Configuration](#credentials-configuration))
3. The MCP server sends the key via `X-MCP-API-Key` header
4. API routes validate the key via `getMcpUser()` in `auth-helpers.ts`

## Available Tools (52 total)

| Category | Tools |
|----------|-------|
| Tickets | `get_ticket`, `list_tickets`, `create_ticket`, `update_ticket`, `move_ticket`, `delete_ticket`, `search_tickets`, `move_ticket_to_project` |
| Activity | `get_ticket_activity` |
| Comments | `list_comments`, `add_comment`, `update_comment`, `delete_comment` |
| Ticket Links | `list_ticket_links`, `add_ticket_link`, `remove_ticket_link` |
| Projects | `list_projects`, `get_project`, `create_project`, `update_project`, `delete_project` |
| Sprints | `list_sprints`, `get_sprint`, `create_sprint`, `update_sprint`, `start_sprint`, `complete_sprint`, `delete_sprint` |
| Members | `list_members`, `add_member`, `remove_member`, `change_member_role`, `list_users`, `get_user` |
| Labels | `list_labels`, `create_label`, `update_label`, `delete_label`, `add_label_to_ticket`, `remove_label_from_ticket` |
| Columns | `list_columns`, `create_column`, `rename_column`, `reorder_column`, `delete_column` |
| Attachments | `get_upload_config`, `list_attachments`, `add_attachment`, `delete_attachment` |
| Repository | `get_repo_context`, `get_branch_name` |
| Account | `whoami` |

`delete_project` needs the user's PUNT password as well as `confirm: true`: the server checks the password of the account the API key belongs to before it deletes a project (`DELETE /api/projects/[key]` goes through `requireReauth`), and an API key cannot stand in for it. Pass it as `confirmPassword`, plus `totpCode` (and `isRecoveryCode: true` for a recovery code) when the account has two-factor authentication. **Ask the user for it each time**; never guess it, reuse one from earlier in the conversation without asking, or write it anywhere. Without it, or with a wrong one, the tool returns the server's message (`Password is required to confirm this action`, `Invalid password`, `2FA code required`); 5 wrong attempts lock confirmations for 15 minutes. It is the only tool that calls a route requiring this confirmation.

`get_ticket_activity` returns a ticket's history (field changes and comments) one page at a time, listed oldest first. Optional `limit` (default 30, max 100), `type` (`all`, `activity`, `comment`) and `cursor`; when older entries exist the result names the cursor to pass. Sprint history is not included.

A user whose account was deleted is still named in `list_comments`, `get_ticket_activity` and as the reporter in `get_ticket`, as `Name (deleted user)`; once an administrator erased the record of the account, as `Deleted user`. Entries without any user are attributed to `System`.

`add_ticket_link` and `remove_ticket_link` change a ticket, so they need the right to edit it: `tickets.manage_any`, or `tickets.manage_own` for a ticket the key's user created. The ticket in question is the source (`fromKey`) when adding and the ticket named by `key` when removing, which may be either end of the link. The ticket at the other end only has to be in the same project. Without that right the tool reports the API's 403. `list_ticket_links` needs project membership only.

`add_attachment` uploads the file and attaches it in two API calls. The second names the stored file only (`filename` from the upload's answer): the server reads the size and type from the file it stored and refuses anything that is not an upload on this server, or a file that is already attached to a ticket. The `filename` given to the tool is kept as the name the attachment is listed under (`list_attachments`); it is display text and never decides which file is attached or its type. `delete_attachment` removes the attachment but keeps the stored file.

Attaching needs the right to edit the ticket (`tickets.manage_any`, or `tickets.manage_own` for a ticket the key's owner created), as `update_ticket` does. Removing an attachment needs the same for a file the key's owner attached; `attachments.manage_any` removes any.

### Members, users and email addresses

The member tools call the API with the configured key, so the server decides what that key's user may see and do:

- `list_members` shows name, username and role. The email column appears only with a system admin's key.
- `add_member` takes the person's **exact username or exact email address**. A name that cannot be added gets one fixed answer whether or not such an account exists, and wrong guesses are rate limited (10 per 15 minutes per user). With a system admin's key a display name also works, because that key can read the list of all users.
- `remove_member` and `change_member_role` look the person up among the project's members (name or username).
- `create_ticket` and `update_ticket` look an assignee or reporter up among the project's members (name or username), so they work with any member's key. Only a member of the project can be named.
- `whoami` lists the projects the key's user is a member of, with the role in each.
- `list_users` needs a system admin's key. `get_user` looks up anyone with a system admin's key, and only the key's own user (by username) otherwise.

### Naming a label, column or sprint

Every tool that takes the name of a label, column or sprint finds it the same
way (`src/resolve-name.ts`):

1. The name as written, ignoring case and spaces around it. "Sprint 1" is never
   taken for "Sprint 10".
2. Otherwise a part of a name, when it fits exactly one.
3. Otherwise nothing is changed: the answer lists the candidates, with the
   number and status of sprints and the position of columns.

An empty name matches nothing. Sprints can share a name, and then the name alone
is not enough: give the sprint's number as `#5`. Two columns of one name have to
be told apart by renaming one on the board. Labels cannot share a name.

`update_label` changes the label in place (`PATCH /api/projects/[key]/labels/[labelId]`,
needs `labels.manage`): it stays on its tickets. A name another label has is refused
with the API's 409 and nothing is changed.

### Ticket keys

Every tool reads ticket keys with one parser, `parseTicketKey()` in `src/utils.ts`.
It accepts the project keys the app accepts: any 1 to 10 characters, in upper or
lower case, such as `AB2-15`, `2B-1` or `MY-APP-3`. The ticket number is what follows
the last hyphen. Do not match ticket keys with a pattern of your own, and encode the
project key in a URL (`src/api-client.ts` does).

A filter of `list_tickets` may cover several: the part of a name selects every
label, column or sprint it fits, and the answer says which.

### Attachments and uploaded files

`add_attachment` uploads the file for the ticket's project (`projectId` form field of `POST /api/upload`): only members of that project, and system admins, can open it afterwards. Uploaded files are not public: `GET /uploads/<file>` needs a session or the `X-MCP-API-Key` header of a user who can see the file's project, and answers `401` without credentials and `404` for a file that user may not see. The tools return attachment ids and names, not file URLs.

## Querying Conventions

When using the MCP server, follow these conventions:

- **All tickets are in scope by default.** Do not assume only "To Do", backlog, or active sprint unless the user explicitly scopes the query (e.g. "in the current sprint", "in the backlog", "To Do tickets only").
- When applying filters, state which filters were used so the user knows what was included/excluded.
- When auditing or reviewing tickets (e.g. checking for missing fields, evaluating points), query all columns and statuses — not just To Do.
- Use your best judgement to scope queries when context makes it obvious (e.g. "what's left to do" implies non-Done tickets), but be transparent about it.

## Credentials Configuration

Store MCP credentials in your user config directory:

| Platform | Path |
|----------|------|
| Linux | `~/.config/punt/credentials.json` (or `$XDG_CONFIG_HOME/punt/`) |
| macOS | `~/Library/Application Support/punt/credentials.json` |
| Windows | `%APPDATA%\punt\credentials.json` |

### Credentials File Format

```json
{
  "servers": {
    "default": {
      "url": "https://punt.example.com",
      "apiKey": "mcp_xxxxx..."
    },
    "subpath": {
      "url": "https://example.com/punt",
      "apiKey": "mcp_yyyyy..."
    },
    "local": {
      "url": "http://localhost:3000",
      "apiKey": "mcp_zzzzz..."
    }
  },
  "activeServer": "default"
}
```

> **Note:** If PUNT is deployed at a subpath (e.g., `NEXT_PUBLIC_BASE_PATH=/punt`), include the basePath in the URL (e.g., `https://example.com/punt`).

This supports:
- **Multiple PUNT servers**: Work, personal, local dev environments
- **Named server profiles**: Switch between servers via `PUNT_SERVER` env var
- **Hot-reload**: Credentials are re-read every 5 seconds (no restart needed)

### Resolution Priority

1. `PUNT_API_KEY` + `PUNT_API_URL` env vars (CI/automation)
2. `PUNT_SERVER` env var → lookup named server in credentials.json
3. `activeServer` from credentials.json
4. Fallback to "default" server

## Claude Code Configuration

Create `.mcp.json` in your project root (gitignored):

```json
{
  "mcpServers": {
    "punt": {
      "type": "stdio",
      "command": "pnpm",
      "args": ["--dir", "mcp", "exec", "tsx", "src/index.ts"]
    }
  }
}
```

For CI/automation, override with environment variables:

```json
{
  "mcpServers": {
    "punt": {
      "type": "stdio",
      "command": "pnpm",
      "args": ["--dir", "mcp", "exec", "tsx", "src/index.ts"],
      "env": {
        "PUNT_API_KEY": "$MCP_API_KEY",
        "PUNT_API_URL": "https://punt.example.com"
      }
    }
  }
}
```

## Prerequisites

For full workflow support:
- PUNT server running (local `pnpm dev` or remote)
- Credentials configured in user config directory
- [GitHub CLI (`gh`)](https://cli.github.com/) authenticated — used for PR creation, merging, and issue management
- Git configured for the repository

## Repository Integration

The MCP server supports per-project repository configuration for AI agent context.

### MCP Tools

- `get_repo_context` - Get full repository context including URL, paths, branch template, environment branches, and agent guidance. Optionally pass a ticket number to get a suggested branch name.
- `get_branch_name` - Generate a branch name for a specific ticket using the project's branch template.

### Branch Template Variables

- `{type}` - Ticket type mapped to conventional commit prefix (bug→fix, story→feat, task→chore)
- `{key}` - Full ticket key (e.g., PUNT-42)
- `{number}` - Ticket number only (e.g., 42)
- `{slug}` - Slugified ticket title
- `{project}` - Project key lowercase

Configure repository settings in the PUNT web UI: **Project Settings > Repository Tab**

## Parallel Subagents

When launching multiple Claude Code subagents in parallel, each must work in its own git worktree to avoid branch-switching conflicts:

```bash
git worktree add /tmp/worktree-<branch-name> -b <branch-name> main
cd /tmp/worktree-<branch-name>
# Do all work here, then commit, push, and create PR from this directory
```

Without worktrees, agents overwrite each other's file changes and cause linter/commit failures.

## Code Conventions

- **Use `??` (nullish coalescing), not `||`:** For values where `0`, `false`, or empty string are valid, always use `??`. Example: `storyPoints ?? null` not `storyPoints || null` (the latter silently discards `0`).

## Project Structure

```
mcp/
├── src/
│   ├── index.ts          # Server entry point, tool registrations
│   ├── api-client.ts     # HTTP client for PUNT API calls
│   ├── config.ts         # Cross-platform config directory resolution
│   ├── credentials.ts    # Credential file reading and server resolution
│   ├── resolve-name.ts   # Which label, column or sprint a name means
│   ├── utils.ts          # parseTicketKey(), formatting helpers (markdown output)
│   └── tools/
│       ├── tickets.ts    # Ticket CRUD tools
│       ├── projects.ts   # Project/member/column tools
│       ├── sprints.ts    # Sprint lifecycle tools
│       ├── labels.ts     # Label management tools
│       └── repository.ts # Repository context and branch name tools
└── package.json
```

## API Endpoint

The MCP server communicates with PUNT via the standard REST API. Authentication is handled via the `X-MCP-API-Key` header, validated by `getMcpUser()` in `src/lib/auth-helpers.ts`.
