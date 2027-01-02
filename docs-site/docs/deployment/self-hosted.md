---
sidebar_position: 3
---

# Self-Hosted Deployment

Deploy PUNT on your own infrastructure for full control.

## Prerequisites

- Node.js 22.22.1 or later
- pnpm (or npm/yarn)
- A server (VPS, dedicated, or local)
- Optional: nginx or Caddy for reverse proxy

## Installation

### Clone Repository

```bash
git clone https://github.com/jmynes/punt.git
cd punt
```

### Install Dependencies

```bash
pnpm install
```

### Guided Setup (Recommended)

The guided installer automates database setup, environment configuration, and admin user creation:

```bash
pnpm run setup
```

The installer will:
1. Detect PostgreSQL and provide install instructions if missing
2. Create the database user and database
3. Generate `.env` with a secure `AUTH_SECRET` and `AUTH_TRUST_HOST=true` (without it, `pnpm start` signs nobody in)
4. Run `prisma db push` to initialize the schema
5. Create an admin user with your chosen credentials

What the installer does and does not do on its own:

- **Nothing runs with `sudo` unasked.** Installing PostgreSQL, creating the role as the `postgres` superuser and changing `pg_hba.conf` are shown as the exact commands first and need a typed `yes`. Express setup never runs them: it prints them for you to run and stops there; run `pnpm run setup` again afterwards.
- **An existing `.env` is kept.** A second run offers the database settings already in it. If you choose something else (another database, demo mode on or off), the installer shows the lines it would change and only changes those. `AUTH_SECRET` is never replaced: sessions and two-factor secrets depend on it. An existing `AUTH_TRUST_HOST`, `AUTH_URL` or `NEXTAUTH_URL` line is never changed.
- **The tracked `.env.test` is not edited.** If your test database is not the default one, its URL goes to `.env.test.local`, which git ignores and the tests read first.

If the role and database already exist and the role can sign in with its password, the installer needs no `sudo` at all: it checks and creates the databases over that connection.

:::tip
`pnpm setup` is a built-in pnpm command. Always use `pnpm run setup` to run the PUNT installer.
:::

After setup completes, skip ahead to [Build Application](#build-application).

### Manual Setup

If you prefer to configure manually:

#### Configure Environment

Create a `.env` file:

```env
# Required
AUTH_SECRET=your-secret-key-here
DATABASE_URL=postgresql://user:password@localhost:5432/punt

# Needed by `pnpm start`, or nobody can sign in.
# With a fixed public URL you can set AUTH_URL=https://punt.example.com instead.
AUTH_TRUST_HOST=true

# Only behind a reverse proxy
TRUST_PROXY=true
```

Generate `AUTH_SECRET`:

```bash
openssl rand -base64 32
```

#### Set Up Database

Install PostgreSQL 16+ and create a database and user:

```bash
sudo apt install postgresql
sudo -u postgres psql -c "CREATE USER punt WITH PASSWORD 'yourpassword' CREATEDB;"
sudo -u postgres psql -c "CREATE DATABASE punt OWNER punt;"
```

Update `DATABASE_URL` in your `.env` file to match your credentials, then initialize the schema:

```bash
pnpm db:push
```

### Build Application

```bash
pnpm build
```

### Start Server

```bash
pnpm start
```

PUNT is now running at `http://localhost:3000`.

## Production Setup

### Process Manager (PM2)

Use PM2 to keep PUNT running:

```bash
# Install PM2
npm install -g pm2

# Start PUNT
pm2 start pnpm --name punt -- start

# Save process list
pm2 save

# Enable startup script
pm2 startup
```

:::warning One process only
Start PUNT in PM2's default fork mode, as above. Do not use cluster mode
(`-i <n>`) or run several copies behind a load balancer: real-time updates and
the closing of event streams when access is revoked only work within one
process. See [Run a Single Process](/deployment/overview#run-a-single-process).
:::

PM2 commands:

```bash
pm2 status       # View status
pm2 logs punt    # View logs
pm2 restart punt # Restart
pm2 stop punt    # Stop
```

### Systemd Service

Alternative to PM2, use systemd:

Create `/etc/systemd/system/punt.service`:

```ini
[Unit]
Description=PUNT Ticketing System
After=network.target

[Service]
Type=simple
User=punt
WorkingDirectory=/opt/punt
ExecStart=/usr/bin/pnpm start
Restart=on-failure
RestartSec=10

# Environment
Environment=NODE_ENV=production
EnvironmentFile=/opt/punt/.env

[Install]
WantedBy=multi-user.target
```

Enable and start:

```bash
sudo systemctl daemon-reload
sudo systemctl enable punt
sudo systemctl start punt
```

## Reverse Proxy

### Nginx

Install nginx:

```bash
sudo apt install nginx
```

Create `/etc/nginx/sites-available/punt`:

```nginx
server {
    listen 80;
    server_name punt.example.com;

    # Redirect HTTP to HTTPS
    return 301 https://$server_name$request_uri;
}

server {
    listen 443 ssl http2;
    server_name punt.example.com;

    # SSL certificates (use certbot)
    ssl_certificate /etc/letsencrypt/live/punt.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/punt.example.com/privkey.pem;

    # Security headers
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header X-XSS-Protection "1; mode=block" always;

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
        proxy_read_timeout 86400;
    }

    # File upload size
    client_max_body_size 100M;
}
```

Enable site:

```bash
sudo ln -s /etc/nginx/sites-available/punt /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
```

### Caddy

Simpler alternative with automatic HTTPS:

Install Caddy:

```bash
sudo apt install -y caddy
```

Create `/etc/caddy/Caddyfile`:

```caddy
punt.example.com {
    reverse_proxy localhost:3000
}
```

Reload Caddy:

```bash
sudo systemctl reload caddy
```

Caddy automatically obtains and renews SSL certificates.

### Subpath Deployment

To serve PUNT at a subpath (e.g., `https://example.com/punt`), set the `NEXT_PUBLIC_BASE_PATH` environment variable:

```env
NEXT_PUBLIC_BASE_PATH=/punt
NEXT_PUBLIC_APP_URL=https://example.com
```

Then configure your reverse proxy to route the subpath:

**Nginx:**

```nginx
location /punt {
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
    proxy_read_timeout 86400;
}
```

**Caddy:**

```caddy
example.com {
    handle_path /punt/* {
        reverse_proxy localhost:3000
    }
}
```

:::note
When using basePath, MCP credentials must include the full URL with the subpath:
```json
{
  "url": "https://example.com/punt",
  "apiKey": "mcp_xxxxx..."
}
```
:::

## SSL/HTTPS

### Let's Encrypt with Certbot

```bash
# Install certbot
sudo apt install certbot python3-certbot-nginx

# Obtain certificate
sudo certbot --nginx -d punt.example.com

# Auto-renewal (usually configured automatically)
sudo certbot renew --dry-run
```

## File Storage

### Configure Upload Directory

Uploads are written to `public/uploads/` inside the install directory (`/opt/punt/public/uploads/`). PUNT serves them itself and checks who is asking: do not add a proxy rule that serves this directory directly (see [Security Model](/deployment/overview#security-model)). The path is not configurable. Make sure it is writable by the `punt` user and survives redeploys.

To keep uploads on a separate disk or volume, replace the directory with a symlink:

```bash
sudo mkdir -p /var/data/punt/uploads
sudo chown punt:punt /var/data/punt/uploads

# Move any existing uploads across, then link the directory
sudo rsync -a /opt/punt/public/uploads/ /var/data/punt/uploads/
sudo rm -rf /opt/punt/public/uploads
sudo -u punt ln -s /var/data/punt/uploads /opt/punt/public/uploads
```

The examples below use `/opt/punt/public/uploads/`, which works with or without the symlink.

### Backup Uploads

Add to your backup script:

```bash
rsync -av /opt/punt/public/uploads/ /backup/punt/uploads/
```

## Database Backup

### Automated Backups

Create `/opt/punt/backup.sh`:

```bash
#!/bin/bash
BACKUP_DIR=/backup/punt
DATE=$(date +%Y%m%d_%H%M%S)

# Create backup directory
mkdir -p $BACKUP_DIR

# Backup database
pg_dump $DATABASE_URL > $BACKUP_DIR/punt_$DATE.sql

# Backup uploads
tar -czhf $BACKUP_DIR/uploads_$DATE.tar.gz /opt/punt/public/uploads/

# Keep last 7 days of backups
find $BACKUP_DIR -name "punt_*.sql" -mtime +7 -delete
find $BACKUP_DIR -name "uploads_*.tar.gz" -mtime +7 -delete
```

Schedule with cron:

```bash
crontab -e
# Add:
0 2 * * * /opt/punt/backup.sh
```

### Restore from Backup

```bash
# Stop PUNT
sudo systemctl stop punt

# Restore database
psql $DATABASE_URL < /backup/punt/punt_YYYYMMDD.sql

# Restore uploads
tar -xzf /backup/punt/uploads_YYYYMMDD.tar.gz --keep-directory-symlink -C /

# Start PUNT
sudo systemctl start punt
```

## Security Hardening

### Firewall

```bash
# Allow only necessary ports
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow ssh
sudo ufw allow http
sudo ufw allow https
sudo ufw enable
```

### Dedicated User

Run PUNT as a dedicated user:

```bash
# Create user
sudo useradd -r -s /bin/false punt

# Set ownership
sudo chown -R punt:punt /opt/punt
sudo chown -R punt:punt /var/data/punt
```

### Environment Security

Protect the `.env` file:

```bash
chmod 600 /opt/punt/.env
chown punt:punt /opt/punt/.env
```

### Personal Data of Deleted Accounts

Deleting an account removes the password, two-factor settings, sessions, API
keys and avatar. Two things are kept on purpose:

- The **name** the user had stays on their comments, reported tickets and
  activity entries, visible to everybody who can see that content.
- A **record of the account** (name, username, email address, creation and
  deletion dates, who deleted it) is kept in the `DeletedUser` table, visible
  to system administrators only, and included in database backups.

To remove a person completely, an administrator erases the record under
Admin > Users > Deleted accounts > **Erase record** (password required). The
content then reads "Deleted user". Backups made before that still contain the
record, as they contain everything else.

## Updates

Read the [Upgrade Notes](/deployment/overview#upgrade-notes) before updating: they list what each change needs from an existing installation.

### Update Process

```bash
# Stop PUNT
sudo systemctl stop punt

# Backup database
pg_dump $DATABASE_URL > /var/data/punt/punt_before_update.sql

# Pull updates
cd /opt/punt
git pull

# Install dependencies
pnpm install

# Update the database schema (adds what is missing, and runs the one-time
# data updates listed in the Upgrade Notes)
pnpm db:push

# Build
pnpm build

# Start PUNT
sudo systemctl start punt
```

### Rollback

If an update fails:

```bash
# Stop PUNT
sudo systemctl stop punt

# Restore database (the backup taken before the update)
psql $DATABASE_URL -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"
psql $DATABASE_URL < /var/data/punt/punt_before_update.sql

# Checkout previous version
git checkout <previous-tag>

# Rebuild. Regenerate the Prisma client so it matches the checked-out
# version (required when the rollback crosses a Prisma major version).
pnpm install
pnpm db:generate
pnpm build

# Start PUNT
sudo systemctl start punt
```

## Monitoring

### Log Rotation

Create `/etc/logrotate.d/punt`:

```
/var/log/punt/*.log {
    daily
    missingok
    rotate 14
    compress
    delaycompress
    notifempty
    create 0640 punt punt
    sharedscripts
    postrotate
        systemctl reload punt >/dev/null 2>&1 || true
    endscript
}
```

### Health Monitoring

Simple health check script:

```bash
#!/bin/bash
if ! curl -sf http://localhost:3000/ > /dev/null; then
    echo "PUNT is down!"
    # Send alert (email, Slack, etc.)
fi
```

Add to cron for periodic checks:

```bash
*/5 * * * * /opt/punt/health-check.sh
```

## Docker (Alternative)

If you prefer containerization, create a `Dockerfile`:

```dockerfile
FROM node:22-alpine

WORKDIR /app

# Install pnpm
RUN npm install -g pnpm

# Copy package files
COPY package.json pnpm-lock.yaml ./

# Install dependencies
RUN pnpm install --frozen-lockfile

# Copy source
COPY . .

# Generate Prisma client
RUN pnpm db:generate

# Build
RUN pnpm build

# Expose port
EXPOSE 3000

# Start
CMD ["pnpm", "start"]
```

Build and run:

```bash
docker build -t punt .
docker run -d \
  -p 3000:3000 \
  -e AUTH_SECRET=your-secret \
  -e DATABASE_URL=postgresql://user:password@your-db-host:5432/punt \
  punt
```
