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
# Should output v20.x.x or higher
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
| `AUTH_TRUST_HOST` | Trust proxy headers | `false` |
| `TRUST_PROXY` | Trust X-Forwarded-For | `false` |
| `NEXT_PUBLIC_DEMO_MODE` | Enable demo mode | `false` |
| `NEXT_PUBLIC_BASE_PATH` | Subpath deployment (e.g., `/punt`) | `` (root) |
| `NEXT_PUBLIC_APP_URL` | Public URL for email links | `http://localhost:3000` |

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

Uploaded files are stored in `public/uploads/` inside the PUNT install directory and served at `/uploads/...`:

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

## Security Checklist

Before deploying to production:

- [ ] Generate a strong `AUTH_SECRET`
- [ ] Set `AUTH_TRUST_HOST=true` only behind trusted proxy
- [ ] Set `TRUST_PROXY=true` only behind trusted proxy
- [ ] Enable HTTPS (via reverse proxy or directly)
- [ ] Configure firewall rules
- [ ] Set up database backups
- [ ] Review file upload limits
- [ ] Test rate limiting

## Monitoring

### Health Check

PUNT responds to requests at the root path:

```bash
curl http://localhost:3000/
```

### Logs

Application logs are written to stdout. Use your platform's log aggregation:

- **Railway**: Built-in log viewer
- **Docker**: `docker logs <container>`
- **systemd**: `journalctl -u punt`

## Scaling

### Horizontal Scaling

PUNT uses PostgreSQL, which supports concurrent connections natively. You can run multiple PUNT instances pointed at the same database for horizontal scaling.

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
1. Admin Panel → Database → Export
2. Store the JSON backup securely

### File Backup

Backup the uploads directory:

```bash
tar -czhf uploads-backup.tar.gz /path/to/punt/public/uploads/
```

## Next Steps

- [Deploy to Railway](/deployment/railway) - Quick cloud deployment
- [Self-Hosted Guide](/deployment/self-hosted) - Full control deployment
