---
sidebar_position: 1
---

# Deployment Overview

PUNT can be deployed in several ways depending on your needs.

## Deployment Options

| Option | Best For | Database | Complexity |
|--------|----------|----------|------------|
| [Railway](/deployment/railway) | Quick cloud deployment | PostgreSQL | Low |
| [Self-Hosted](/deployment/self-hosted) | Full control | PostgreSQL | Medium |
| Demo Mode | Evaluation | localStorage | Minimal |

## Requirements

### Node.js

PUNT requires **Node.js 22.22.1 or later** (enforced in `package.json` and `.node-version`).

Check your version:
```bash
node --version
# Should output v22.22.1 or higher
```

### Package Manager

pnpm is recommended:
```bash
npm install -g pnpm
```

### Environment Variables

All deployments need certain environment variables:

#### Required

| Variable | Description | Example |
|----------|-------------|---------|
| `AUTH_SECRET` | NextAuth.js secret key | `openssl rand -base64 32` |
| `DATABASE_URL` | PostgreSQL connection string | `postgresql://user:password@localhost:5432/punt` |

#### Optional

| Variable | Description | Default |
|----------|-------------|---------|
| `AUTH_TRUST_HOST` | Accept the host name of each request. `pnpm start` signs nobody in without this or `AUTH_URL`. Any value counts, `false` too | not set (`true` after `pnpm run setup`) |
| `AUTH_URL` | Fixed [public URL](#public-url) (e.g., `https://punt.example.com`, no path) for sign-in, instead of `AUTH_TRUST_HOST`, and for email links | not set |
| `NEXTAUTH_URL` | [Public URL](#public-url) for email links when `AUTH_URL` is not set. Does not replace `AUTH_TRUST_HOST` or `AUTH_URL` | not set |
| `TRUST_PROXY` | Trust X-Forwarded-For | `false` |
| `REAUTH_GRANT_TTL_SECONDS` | Seconds one password confirmation covers bulk changes and undo on the admin Users page (max 900) | `300` |
| `SESSION_ENCRYPTION_SECRET` | Secret that users' chat credentials (Anthropic API key, Claude CLI sign-in, MCP key) are encrypted with. Can be set later; changing or removing it makes users enter them again | `AUTH_SECRET` |
| `PUNT_API_URL` | Where the [Claude CLI chat provider](../user-guide/admin.md#claude-chat) reaches this server, from the server itself | `http://localhost:3000` |
| `NEXT_PUBLIC_DEMO_MODE` | Enable demo mode | `false` |
| `NEXT_PUBLIC_BASE_PATH` | Subpath deployment (e.g., `/punt`) | `` (root) |
| `NEXT_PUBLIC_APP_URL` | [Public URL](#public-url) for email links when neither of the two above is set | not set |
| `EMAIL_SMTP_PASSWORD` | Password for the mail server (**Admin > System Settings > Email**) | not set |
| `EMAIL_RESEND_API_KEY` | API key for [Resend](https://resend.com) | not set |

### Public URL

Links in emails (password reset, email verification) cannot use the address of a request, because the client chooses it. They use the first of `AUTH_URL`, `NEXTAUTH_URL` and `NEXT_PUBLIC_APP_URL` that is set; an empty value counts as not set. Without any of them the links point at `http://localhost:3000`, so set one before you switch email on.

Links use only the scheme, host and port. Leave the path out of `AUTH_URL`: sign-in reads it, and on a subpath a value like `https://example.com/punt/api/auth` breaks it. For a [subpath deployment](/deployment/self-hosted#subpath-deployment) the path comes from `NEXT_PUBLIC_BASE_PATH`.

### Generating AUTH_SECRET

Generate a secure secret:

```bash
openssl rand -base64 32
```

Or use Node.js:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

## Guided Setup

The fastest way to configure PUNT for any deployment is the guided installer:

```bash
pnpm install
pnpm run setup
```

This interactively configures PostgreSQL, generates `.env`, pushes the database schema, and creates an admin user. It also offers a **demo mode** path that skips database setup entirely.

The installer can be run again at any time. It keeps an existing `.env` (changing only the lines you agree to, never `AUTH_SECRET`), and shows every command that needs `sudo` before asking whether to run it. Express setup does not run those commands: it prints them.

`pnpm start` signs nobody in until `.env` has `AUTH_TRUST_HOST=true` or `AUTH_URL`. A full install sets `AUTH_TRUST_HOST=true` for you, unless `.env` already has a line for `AUTH_TRUST_HOST`, `AUTH_URL` or `NEXTAUTH_URL`: those are never changed. Express setup does not add it to an existing `.env` that already works; the closing text then says what is missing. Behind a proxy with a fixed public URL you can set `AUTH_URL` instead.

:::tip
`pnpm setup` is a built-in pnpm command. Always use `pnpm run setup` to run the PUNT installer.
:::

## Build Process

### Production Build

```bash
# Install dependencies
pnpm install

# Generate Prisma client
pnpm db:generate

# Build the application
pnpm build
```

### Start Production Server

```bash
pnpm start
```

The server starts on port 3000 by default.

## Database Setup

### PostgreSQL (Required)

PUNT requires PostgreSQL 16 or later. Set the `DATABASE_URL` environment variable to your PostgreSQL connection string:

```env
DATABASE_URL=postgresql://user:password@localhost:5432/punt
```

PUNT connects through node-postgres. The app uses TLS only when the URL asks for it and never falls back to plaintext: for a server that requires TLS add `?sslmode=verify-full`. The certificate chain and host name are verified, so a private or self-signed CA must be supplied through `NODE_EXTRA_CA_CERTS` or `&sslrootcert=/path/ca.pem`; `?sslmode=no-verify` encrypts without verifying. `sslmode=require` and `prefer` currently behave like `verify-full` but print a node-postgres warning. The Prisma CLI used by `pnpm db:push` is more lenient (it uses TLS when offered and does not verify the certificate), so a successful schema push does not prove the app can connect. Do not put `schema` in the URL: the CLI would create the tables there while the app always reads `public`. `connection_limit`, `pool_timeout`, `connect_timeout` and `pgbouncer` are accepted and ignored; each process uses up to 10 connections and waits up to 10 seconds for one.

Once configured, initialize the schema:

```bash
# Create database tables
pnpm db:push
```

## File Storage

Uploaded files are stored in `public/uploads/` inside the PUNT install directory and served at `/uploads/...` by PUNT, which checks who is asking (see [Security Model](#security-model)):

```
public/uploads/
├── avatars/       # User profile pictures
├── branding/      # Custom logo
└── *.png, *.pdf…  # Ticket attachments and inline images
```

### Persistent Storage

Ensure `public/uploads/` is:
1. Persistent (not ephemeral)
2. Backed up regularly
3. Has sufficient disk space

PUNT deletes files that nothing has referred to for 7 days; see
[Unused Files](/api-reference/upload#unused-files).

## Reverse Proxy

When running behind a reverse proxy (nginx, Caddy, etc.):

### Enable Trust Proxy

```env
AUTH_TRUST_HOST=true
TRUST_PROXY=true
```

### Nginx Configuration

```nginx
server {
  listen 80;
  server_name punt.example.com;

  location / {
    proxy_pass http://localhost:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection 'upgrade';
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_cache_bypass $http_upgrade;

    # SSE support
    proxy_buffering off;
    proxy_cache off;
  }
}
```

### Caddy Configuration

```caddy
punt.example.com {
  reverse_proxy localhost:3000
}
```

Caddy automatically handles HTTPS and headers.

### HTTP/2 and Real-Time Connections

PUNT keeps its pages in sync over Server-Sent Events. Every open tab holds
long-lived connections for this: two on any page (user events and the project
list) and a third on project pages (board, backlog, sprints, a ticket, project
settings).

Browsers allow only **six HTTP/1.1 connections per host**, shared by all tabs.
Two project tabs already use all six, and from then on every other request in
any tab (page loads, saves, a third tab) waits until a tab is closed. HTTP/2
carries all requests of a host over one connection, so the limit does not apply.

Browsers only speak HTTP/2 over HTTPS, so serve PUNT through a reverse proxy
that terminates TLS with HTTP/2 enabled. The hop from the proxy to PUNT can stay
HTTP/1.1.

- **Caddy** enables HTTP/2 (and HTTP/3) by default.
- **nginx**: add `http2 on;` to the HTTPS server block (nginx 1.25.1 or later;
  on older versions use `listen 443 ssl http2;`).

Opening PUNT directly at `http://host:3000` is HTTP/1.1 and is fine for trying
it out in a single tab.

## Security Model

Who can reach what on a PUNT installation. The checklist below assumes these rules.

### Uploaded Files

Files under `/uploads/` are served by PUNT itself, and every request is checked:

| File | Who can open it |
|------|-----------------|
| Avatars (`/uploads/avatars/`) and the logo (`/uploads/branding/`) | Anyone, signed in or not (the login page shows them) |
| A file uploaded to a project: ticket attachments, images in descriptions | Signed-in members of that project, and system admins |
| A file uploaded without naming a project | The person who uploaded it, and system admins |
| A file PUNT has no record of | System admins |

- A session cookie or an MCP API key (`X-MCP-API-Key`) both work. Without
  either the answer is `401`; a signed-in user who may not see the file gets
  the same `404` as for a file that does not exist.
- A file belongs to **one** project, decided when it is uploaded. Pasting its
  URL into a ticket of another project, or attaching it there, does not give
  that project's members access. Moving a ticket to another project takes its
  attachments and embedded images along.
- Someone who leaves a project loses access to its files, including the ones
  they uploaded.
- Files that are not public are sent with `Cache-Control: private, no-cache`
  and an `ETag`: browsers keep a copy but ask PUNT before each use, so access
  that was withdrawn stops working at once. Images, video and PDF are shown in
  the browser; Office documents, text and CSV are downloaded.

:::warning
Do not serve `public/uploads/` from your reverse proxy or a CDN (an nginx
`alias`, Caddy `file_server`, a bucket in front of the directory). That hands
out every file to anyone with its URL. Proxy `/uploads/` to PUNT like every
other path, and do not let a shared cache store those responses.
:::

### GitHub Webhooks

`POST /api/webhooks/github` is reachable without signing in, so a push is only
processed when PUNT can tell who sent it:

- A project with a **webhook secret** processes a push only if it is signed
  with that secret (`X-Hub-Signature-256`).
- A project **without a secret rejects every push**, unless "Accept unsigned
  webhooks" is switched on in Project Settings > Hooks. With that on, anyone
  who knows the project's repository URL can send commit messages that move or
  close its tickets. It is off by default; prefer a secret.
- Every rejected request gets the same `401`, whatever the reason.

The Hooks tab shows a notice when a project has a repository but neither a
secret nor the opt-in, because its webhooks are then being rejected.

### The User Directory

- **Email addresses** of other people are sent to system admins only. Project
  members see each other's names, usernames and avatars.
- **System admins** can list and search every account, and add anyone to a
  project.
- **Project owners** (anyone who may manage a project's members) cannot browse
  accounts: PUNT lets anyone register, so the list would include strangers.
  They add a person by that person's **exact username or exact email
  address**. A wrong guess always gets the same answer, and guesses are rate
  limited (10 per 15 minutes per person).

## Security Checklist

Before deploying to production:

- [ ] Generate a strong `AUTH_SECRET`
- [ ] On a public server, keep `AUTH_TRUST_HOST=true` only behind a proxy that sets the `Host` header, or remove it and set `AUTH_URL` to the public URL
- [ ] Set `TRUST_PROXY=true` only behind trusted proxy
- [ ] Enable HTTPS (via reverse proxy or directly)
- [ ] Configure firewall rules
- [ ] Set up database backups
- [ ] Review file upload limits
- [ ] Test rate limiting
- [ ] Proxy `/uploads/` to PUNT; do not serve `public/uploads/` from the proxy or a CDN
- [ ] Give every project that uses GitHub webhooks a webhook secret

## Monitoring

### Health Check

PUNT responds to requests at the root path:

```bash
curl http://localhost:3000/
```

### Logs

Application logs are written to stdout and stderr (warnings and errors). Use your platform's log aggregation:

- **Railway**: Built-in log viewer
- **Docker**: `docker logs <container>`
- **systemd**: `journalctl -u punt`

## Scaling

### Run a Single Process

**PUNT must run as one server process: one replica, one container, no cluster
mode.** Do not put several PUNT processes behind a load balancer, do not use
`pm2 start -i <n>` (cluster mode), keep the replica count at 1 on Railway,
Kubernetes and similar platforms, and do not deploy it to a serverless platform
that starts a process per request.

The data itself would be safe with several processes: every write goes through
PostgreSQL, ticket numbers and positions are allocated there under a row lock,
and rate limits are counted there. What does not work is everything that tells an open browser tab
about a change, because that state lives in the memory of the process that
handled the request:

| In memory, per process | Where | With more than one process |
|------------------------|-------|----------------------------|
| Event emitter and the list of open event streams with their users | `src/lib/events.ts` | An event reaches only the tabs whose stream is held by the process that handled the change. Other tabs show stale boards, member lists, roles, projects and branding until they are reloaded. |
| Stream registry used to end streams when access is revoked (`closeUserStreams`) | `src/lib/events.ts`, `src/lib/sse-stream.ts` | A removed member, a disabled account or a demoted admin keeps a stream that was opened on another process, and keeps receiving the events emitted there. The check is otherwise made only when a stream is opened. |
| Sign-out and wipe notices (`user.updated` with `sessionInvalidated`, `database.wiped`) | `src/lib/events.ts` | Tabs on other processes are not told to sign out. The session is still rejected on their next request, but they keep showing the page until then. |
| Delivery queue that keeps events in the order they were emitted | `src/lib/events.ts` | Order is only kept among the events of one process. |
| Stream limits (10 project streams per user, 100 per project) | `src/lib/events.ts` | Counted per process, so the effective limit is multiplied by the number of processes. |
| Database connection pool (10 connections) | `src/lib/prisma-client.ts` | Each process opens its own pool: PostgreSQL must allow 10 connections per process. |
| Rate-limit clean-up timer | `src/lib/rate-limit.ts` | Harmless: the counters are in the database, each process only decides when to sweep expired ones. |
| Session renewal scope (keeps the acting session when 2FA is switched on or off) | `src/lib/session-renewal.ts` | Harmless: it exists only inside the request that makes the change and never has to be seen by another process. |

Two more things are tied to the machine rather than to the process: uploaded
files are written to `public/uploads/` on local disk (several machines would
need a shared volume), and the "update available" check is cached by Next.js
for five minutes per instance.

PUNT does not cache projects, permissions or settings in memory: those are read
from the database on every request, so they are not on this list.

#### What it would take to lift this

Events would have to travel over a bus that every process shares, for example
PostgreSQL `LISTEN`/`NOTIFY` on a dedicated connection or Redis pub/sub: each
`emit*` call publishes the event there, and every process delivers what it
receives to the streams it holds, working out the audience and closing revoked
streams locally as it does today. Payloads must stay small (`NOTIFY` is limited
to 8 kB, which the current events fit), the stream limits need a shared counter
or have to be accepted as per-process, and uploads need shared storage. None of
this exists today.

### Vertical Scaling

For more capacity:
- Increase Node.js memory: `NODE_OPTIONS="--max-old-space-size=4096"`
- Add more CPU cores
- Use SSD storage for database

## Backup Strategy

### Database Backup

Regular PostgreSQL backups:

```bash
pg_dump $DATABASE_URL > backup.sql
```

Or use PUNT's built-in export:
1. Admin Panel → Database → Export, with an encryption password
2. Store the backup file like a credential

Either kind of backup contains every account's password hash and email
address, API keys and webhook secrets. A `pg_dump` file and a PUNT export
without a password hold them readable; see
[What a backup contains](/user-guide/admin#what-a-backup-contains-and-encryption).

Restore a PUNT export into a database prepared with `pnpm db:push`. The
import also creates the indexes that `pnpm db:push` adds on top of the schema,
so a database prepared with a plain `prisma db push` ends up with them too.

### File Backup

Backup the uploads directory:

```bash
tar -czhf uploads-backup.tar.gz /path/to/punt/public/uploads/
```

Keep it together with the database backup of the same time. PUNT deletes files
that have been unused for 7 days, so an older database can refer to files that
are no longer in the current directory.

A PUNT export made in the web interface already contains the uploaded files
of the exported projects, the profile pictures and the custom logo.

## Upgrade Notes

Things an existing installation has to do, or will notice, after updating.
Run `pnpm db:push` after every update; it only adds what is missing.

### From 0.9.6 to 1.0.0

Follow the [update process](/deployment/self-hosted#update-process): back up the
database and `public/uploads/`, then `pnpm install`, `pnpm db:push` and
`pnpm build`. `pnpm db:push` adds tables and columns, numbers the sprints, gives
tickets that shared a position one of their own, and records which project each
uploaded file belongs to. It can be run again at any time.

Check these before you start the new version:

- **`DATABASE_URL`**: the database driver changed. A server that requires TLS
  needs `?sslmode=verify-full` (or `no-verify`) in the URL, and `schema` has to
  be taken out of it. See [PostgreSQL](#postgresql-required).
- **`AUTH_TRUST_HOST` or `AUTH_URL`**: `pnpm start` signs nobody in without one
  of them. Links in emails use `AUTH_URL` when it is set.
- **One server process**: see [Run a Single Process](#run-a-single-process).
- **MCP server**: update it together with PUNT and restart the clients that use
  it.

What users will notice:

- **The Claude CLI chat provider is off** until a system administrator switches
  it on under Admin > System > Chat. It stays experimental; read
  [Claude Chat](/user-guide/admin#claude-chat) first. Chat with an Anthropic API
  key keeps working.
- The **Console** email provider no longer prints or sends anything on a
  production server. Choose SMTP or Resend.
- The sections below describe the other changes.

### The Owner role is always called "Owner"

**Run `pnpm db:push`.** The schema does not change. It gives the Owner role its
name back in projects where an earlier version let it be renamed, and prints
each one. If it lists projects in which it found no Owner role, a system
administrator opens **Project Settings > Roles** there, chooses "Reset to
defaults" and gives the role to a member.

- The Owner role can no longer be renamed in the default roles of new projects,
  and a name stored there before is not used. No other role can be called "Owner".
- MCP server: a partial label, column or sprint name that fits several is answered
  with the list of them instead of taking the first. Update the MCP server
  together with PUNT.

### Files of removed attachments are deleted

**Run `pnpm db:push` before starting the new version.** It adds one nullable
column (`Upload.unreferencedSince`); nothing is changed or removed.

Files of removed attachments and deleted tickets used to stay in
`public/uploads/` forever. They are now deleted once nothing has referred to
them for 7 days ([Unused Files](/api-reference/upload#unused-files)). The 7
days start at the earliest with the update, so files that became unused long
ago are deleted a week after it. Files without a record (the ones the upgrade
to private uploads could not place) are not touched. If you want to keep the
unused files, copy `public/uploads/` within that week.

Webhook secrets generated from now on start with `puntwh_` instead of
`whsec_`. Existing secrets keep working; there is nothing to change.

### Deleted users keep their name on what they wrote

**Run `pnpm db:push`.** It adds one table (`DeletedUser`) and five nullable
columns, and lets a comment exist without an author. Nothing is changed or
removed and it does not ask for confirmation.

What changes:

- **Deleting an account no longer deletes that user's comments.** Comments,
  reported tickets and activity entries stay and show the name the user had,
  marked as a deleted user, to everybody who can see the content.
- **A record of each deleted account is kept**: name, username, email address,
  the dates the account was created and deleted, and who deleted it. Only
  system administrators can see it (Admin > Users > Deleted accounts). An
  administrator can erase a record, after which the content names nobody. See
  [Deleted Accounts](/user-guide/admin#deleted-accounts). If your privacy
  policy promises that deleting an account removes all personal data, update
  it or erase the records.
- Accounts deleted before this update are gone: there is nothing to restore
  or backfill, and their old activity entries keep showing "System".
- Backups made from now on contain the records. Older backups import as
  before.
- An "Undo" of a deleted ticket or a removed attachment that was offered
  before the update can no longer be used after it (the message says it was
  made by an earlier version). Nothing else about them changes.
- API clients: a comment's `author` and `authorId` can now be `null`; see
  `deletedAuthor`, `deletedUser` and `deletedCreator` in the
  [API reference](/api-reference/admin#deleted-accounts).

### Private uploads, signed webhooks, no user directory for project owners

**Run `pnpm db:push`.** It adds a table and two columns (nothing is changed or
removed, and it does not ask for confirmation), then records which project
each existing upload belongs to, from ticket attachments and from `/uploads/`
links in ticket descriptions and comments. It prints how many files it found
and how many it could not place. That pass runs once.

What changes for users:

- **Attachment and image URLs are no longer public.** `/uploads/...` links now
  work only for signed-in members of the file's project (and system admins).
  A link pasted into an email, a chat or another site stops working for people
  who are not signed in to PUNT. Avatars and the logo are unaffected.
- A file that was referenced from tickets of two projects stays with the
  project that referenced it first (the oldest attachment, otherwise the
  oldest mention). Files on disk that no ticket refers to can be opened by
  system admins only.
- **Unsigned GitHub webhooks are rejected.** A project that has a repository
  URL but no webhook secret used to process any request sent to
  `/api/webhooks/github`. It now answers `401` until you either generate a
  webhook secret in Project Settings > Hooks and enter it in the repository's
  webhook settings (recommended), or switch on "Accept unsigned webhooks"
  there. Existing projects are **not** opted in automatically. Projects that
  already use a secret are unaffected.
- **Email addresses are no longer shown to non-admins**: not in member lists,
  not on tickets, comments or activity, and not in the Add Members dialog.
- **Project owners add members by exact username or email address** instead of
  picking from a list of all users. System admins keep the list.
- If your reverse proxy serves `public/uploads/` directly from disk, remove
  that rule: see [Security Model](#security-model).

API clients:

- `GET /api/projects/:key/available-users` now answers
  `{ "mode": "browse" | "exact", "users": [...] }` instead of an array.
- `POST /api/projects/:key/members` accepts `{ "identifier", "roleId" }`
  (exact username or email address) as well as `{ "userId", "roleId" }`.
- User objects in ticket, comment, activity and member responses have no
  `email` field (member responses keep it for system admins).
- `POST /api/upload` takes a `projectId` form field (project key or id). The
  bundled MCP server sends it; update the MCP server together with PUNT.
- `/_next/image` no longer serves `/uploads/` URLs.

## Next Steps

- [Deploy to Railway](/deployment/railway) - Quick cloud deployment
- [Self-Hosted Guide](/deployment/self-hosted) - Full control deployment
