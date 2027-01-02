---
sidebar_position: 2
---

# Deploy to Railway

[Railway](https://railway.app) provides easy deployment with easy PostgreSQL hosting.

## Quick Deploy

### 1. Fork the Repository

Fork [github.com/jmynes/punt](https://github.com/jmynes/punt) to your GitHub account.

### 2. Create Railway Project

1. Go to [railway.app](https://railway.app) and sign in
2. Click **New Project**
3. Select **Deploy from GitHub repo**
4. Choose your forked PUNT repository

### 3. Configure Environment Variables

Add the following environment variables in Railway:

| Variable | Value |
|----------|-------|
| `AUTH_SECRET` | Generate with `openssl rand -base64 32` |
| `DATABASE_URL` | PostgreSQL connection string (provided by Railway PostgreSQL plugin) |
| `AUTH_TRUST_HOST` | `true` |

### 4. Add PostgreSQL Plugin

PUNT requires a PostgreSQL database:

1. In your Railway project, click **+ New**
2. Select **Database** → **PostgreSQL**
3. Railway will provision a PostgreSQL instance and automatically set `DATABASE_URL` in your service environment

### 5. Deploy

Railway will automatically:
1. Detect the Nixpacks configuration
2. Install dependencies with pnpm
3. Build the Next.js application
4. Start the production server

## Configuration Files

PUNT includes Railway-specific configuration:

### railway.toml

```toml
[build]
builder = "NIXPACKS"

[deploy]
startCommand = "pnpm start"
restartPolicyType = "ON_FAILURE"
restartPolicyMaxRetries = 3
```

### .node-version

Specifies Node.js 22.22.1, the minimum PUNT supports.

## Environment Variables Reference

### Required

| Variable | Description |
|----------|-------------|
| `AUTH_SECRET` | JWT signing secret |
| `DATABASE_URL` | PostgreSQL connection string |
| `AUTH_TRUST_HOST` | Trust Railway's proxy |

### Optional

| Variable | Description | Default |
|----------|-------------|---------|
| `PORT` | Server port | `3000` (Railway sets this) |
| `TRUST_PROXY` | Trust X-Forwarded-For | `true` recommended |

## Demo Mode Deployment

For a demo/preview deployment without persistence:

```env
NEXT_PUBLIC_DEMO_MODE=true
AUTH_SECRET=any-secret-value
AUTH_TRUST_HOST=true
```

Demo mode runs entirely client-side with localStorage, so no database is required.

This runs entirely client-side with localStorage.

## Custom Domain

### Add Custom Domain

1. Go to your Railway service settings
2. Click **Settings** → **Networking**
3. Add your custom domain
4. Configure DNS as instructed

Railway provides free HTTPS certificates via Let's Encrypt.

## Troubleshooting

### Database Errors

If you see database errors on startup:

1. Check that `DATABASE_URL` is set on the service and points at your PostgreSQL instance
2. Make sure the schema has been pushed (`pnpm db:push` with that `DATABASE_URL`)
3. An error naming the host `database-url-is-not-set.invalid` means `DATABASE_URL` was empty when the app started

### Build Failures

Check that:
- Node.js 22.22.1+ is being used (`.node-version` file)
- pnpm is available (Railway uses Nixpacks which supports pnpm)

### Memory Issues

If the build runs out of memory:

1. Go to service settings
2. Increase memory limit
3. Redeploy

## Monitoring

### View Logs

1. Go to your Railway service
2. Click **Deployments**
3. Select a deployment to view logs

### Metrics

Railway provides built-in metrics:
- CPU usage
- Memory usage
- Network traffic

## Scaling

### Keep One Replica

Leave the service at **one replica**. PUNT keeps its real-time event streams in
the memory of the server process, so with more replicas each browser tab only
hears about the changes handled by the replica it is connected to, and a
removed member's event stream is not closed on the other replicas. Scale up
(more memory and CPU), not out. See
[Run a Single Process](/deployment/overview#run-a-single-process).

### Upgrade Plan

Railway's free tier includes:
- 500 hours of runtime per month
- 1GB persistent storage

For production use, consider the Developer plan for:
- Unlimited runtime
- More storage
- Custom domains

### Volume Size

Increase volume size in Railway settings if needed:
1. Go to the Volume
2. Click **Settings**
3. Adjust size

## Backup

### Export Database

Use PUNT's built-in export:
1. Log in as admin
2. Go to Admin Panel → Database
3. Enter an encryption password and click Export

The file contains every account's password hash, encrypted or not: store it like a credential.

### Manual Backup

SSH into Railway (requires Pro plan) or use Railway CLI:

```bash
railway run pg_dump $DATABASE_URL > backup.sql
```

## Updates

### Deploy Updates

When you push to your repository:
1. Railway detects the change
2. Builds automatically
3. Zero-downtime deployment

### Manual Redeploy

1. Go to your Railway service
2. Click **Deployments**
3. Click **Redeploy**
