---
sidebar_position: 1
slug: /
---

# Getting Started with PUNT

**PUNT** (Project Unified Nimble Tracker) is a local-first ticketing system with Jira-like backlog and Kanban board functionality. Built for teams who want powerful project management without the complexity.

## Features

- **Kanban Board**: Drag-and-drop task management with customizable columns
- **Backlog Management**: Prioritize and organize work items
- **Sprint Planning**: Plan and track sprints with carryover support
- **Real-time Updates**: Multi-tab and multi-user synchronization via SSE
- **Self-hosted**: Full control over your data with PostgreSQL database
- **Modern Stack**: Built with Next.js 16, React 19, and TypeScript

## Quick Start

### Prerequisites

- Node.js 22.22.1+ (see `.node-version`)
- pnpm (recommended) or npm

### Installation

The easiest way to get started is with the guided installer:

```bash
# Clone the repository
git clone https://github.com/jmynes/punt.git
cd punt

# Install dependencies
pnpm install

# Run the guided installer
pnpm run setup
```

The installer walks you through:
1. **PostgreSQL detection** with platform-specific install instructions
2. **Database setup** (user and database creation)
3. **Environment configuration** (`.env` file with `AUTH_SECRET`, and `AUTH_TRUST_HOST=true` so that `pnpm start` can sign people in)
4. **Prisma schema push** and client generation
5. **Admin user creation** with secure password

What the installer does and does not do on its own:

- **Nothing runs with `sudo` unasked.** Installing PostgreSQL, creating the role as the `postgres` superuser and changing `pg_hba.conf` are shown as the exact commands first and need a typed `yes`. Express setup never runs them: it prints them for you to run and stops there; run `pnpm run setup` again afterwards.
- **An existing `.env` is kept.** A second run offers the database settings already in it. If you choose something else (another database, demo mode on or off), the installer shows the lines it would change and only changes those. `AUTH_SECRET` is never replaced: sessions and two-factor secrets depend on it.
- **The tracked `.env.test` is not edited.** If your test database is not the default one, its URL goes to `.env.test.local`, which git ignores and the tests read first.

Alternatively, set things up manually:

```bash
# Copy and edit the environment file
cp .env.example .env

# Push the database schema
pnpm db:push

# Start the development server
pnpm dev
```

The development server starts with Turbopack on port 3000.

:::tip
`pnpm setup` is a built-in pnpm command. Always use `pnpm run setup` to run the PUNT installer.
:::

### First Steps

1. Open your browser to `http://localhost:3000`
2. Log in with the admin account created during setup (or register a new account — the first user automatically becomes system admin)
3. Create your first project
4. Start adding tickets to your board!

### Demo Mode

Want to try PUNT without setting up a database? The installer offers a demo mode option, or you can enable it manually:

```bash
NEXT_PUBLIC_DEMO_MODE=true pnpm dev
```

See the [Demo Mode](/user-guide/demo-mode) guide for details.

## Architecture Overview

PUNT follows a modern full-stack architecture:

| Component | Technology |
|-----------|------------|
| Frontend | Next.js 16 (App Router), React 19 |
| State Management | Zustand with localStorage persistence |
| Backend | Next.js API Routes |
| Database | PostgreSQL with Prisma ORM |
| Authentication | NextAuth.js v5 with credentials provider |
| Real-time | Server-Sent Events (SSE) |

## What's Next?

- [Authentication Guide](/user-guide/authentication) - Learn about login, registration, and user management
- [Projects](/user-guide/projects) - Create and manage projects
- [Kanban Board](/user-guide/kanban-board) - Master the drag-and-drop board
- [Admin Panel](/user-guide/admin) - System administration and user management
- [Demo Mode](/user-guide/demo-mode) - Try PUNT without a database
- [Deployment](/deployment/overview) - Deploy PUNT to production
- [API Reference](/api-reference/overview) - Integrate with PUNT programmatically
