---
sidebar_position: 7
---

# Admin Panel

The Admin Panel provides system administrators with tools to manage users, configure system settings, and perform database operations.

## Accessing the Admin Panel

Navigate to `/admin` in your browser. Access is restricted to users with the **System Admin** role.

:::note
The first registered user automatically receives system admin privileges.
:::

## User Management

### Viewing Users

The Users page (`/admin/users`) displays all registered users with:

- Username and display name
- Email address
- Admin status badge
- Account status (active/disabled)
- Registration date

### Filtering and Sorting

Users can be filtered by:
- **Status**: Active or disabled accounts
- **Role**: Admin or regular users
- **Search**: Username, name, or email

Sort by clicking column headers.

### Creating Users

Admins can create users directly:

1. Click **+ New User**
2. Fill in user details:
   - Username (required)
   - Email (optional)
   - Display name (optional)
   - Password (required)
3. Optionally grant admin privileges
4. Click **Create User**

:::info
Creating users requires password confirmation to prevent unauthorized access.
:::

### Managing User Accounts

#### Enable/Disable Users

Disabled users cannot log in but their data is preserved:

1. Find the user in the list
2. Click the toggle switch in the Status column
3. Confirm the action

:::warning
Self-disabling is prevented. You cannot disable your own account.
:::

#### Grant/Revoke Admin

Toggle admin privileges:

1. Find the user in the list
2. Click the toggle in the Admin column
3. Confirm the action

:::danger
**Sole Admin Protection**: If you're the only admin, you cannot revoke your own admin status. This prevents accidental lockout.
:::

#### Password Confirmation

Enabling or disabling users and granting or revoking admin status ask for your
password (and a two-factor code, if your account has 2FA enabled). One
confirmation covers the changes you make on the Users page during the next
5 minutes, including bulk actions and undo/redo (Ctrl+Z / Ctrl+Y). After that,
the next change asks again; an undo you confirm late is not lost.

The confirmation belongs to your browser session: it ends when you sign out or
change your password, and it is not shared with other browsers or devices.
Creating or deleting a user (one or several at once) and resetting a password or 2FA always ask.

After 5 wrong passwords, confirmations are refused for up to 15 minutes.

#### Delete Users

Users can be permanently deleted:

1. Click the delete button for the user
2. Enter your password (and a two-factor code, if your account has 2FA enabled) to confirm
3. Click **Delete User**

To delete several users at once, select them and choose **Delete** in the bulk actions: you confirm once, in the same way, for the whole selection. Users that cannot be deleted are left alone and listed with the reason; the others are deleted.

A user cannot be deleted while they are the last active system administrator, or the only owner of a project (the message names the projects: give the project another owner, or delete it, first).

:::danger
User deletion is permanent: the account cannot be restored. Consider disabling instead if the user may come back.
:::

#### What a Deleted User Leaves Behind

Deleting a user (or a user deleting their own account) removes the account and everything private to it. What the user wrote stays: their comments, the tickets they reported, their changes in the activity history and the files they attached. Wherever that content names them, everybody sees the name they had, in muted italics with a dotted underline and a crossed-out person as avatar; hovering it says "Deleted user". A comment by a deleted user can no longer be edited by its author; members with permission to manage any comment can still edit or delete it.

The username and email address of a deleted account are free again: a new account that takes them is a different user and owns none of the old content.

#### Deleted Accounts

**Admin > Users > Deleted accounts** lists the accounts that were deleted: name, username, email address, when the account was created, when it was deleted and by whom (an administrator's name, or the user). Only system administrators can open this list, and only they see the username and email address in the tooltip of a deleted user's name. There is no restore.

**Erase record** removes the record of one deleted account, for example for a privacy request. It asks for your password (and two-factor code). Afterwards nothing names that person any more: their comments and history stay, labelled "Deleted user". This cannot be undone.

Accounts deleted before this version left no record: their activity entries show "System" and their comments were removed, as before.

## System Settings

Access system settings at `/admin/settings`.

### Upload Configuration

Configure file upload limits:

| Setting | Description | Default |
|---------|-------------|---------|
| **Max Image Size** | Maximum size for image uploads | 10 MB |
| **Max Video Size** | Maximum size for video uploads | 100 MB |
| **Max Document Size** | Maximum size for document uploads | 25 MB |
| **Max Attachments** | Maximum attachments per ticket | 20 |

### Allowed File Types

Control which file types can be uploaded:

**Images:**
- JPEG (`image/jpeg`)
- PNG (`image/png`)
- GIF (`image/gif`)
- WebP (`image/webp`)

**Videos:**
- MP4 (`video/mp4`)
- WebM (`video/webm`)
- OGG (`video/ogg`)
- QuickTime (`video/quicktime`)

**Documents:**
- PDF (`application/pdf`)
- Word (`application/msword`, `application/vnd.openxmlformats-officedocument.wordprocessingml.document`)
- Excel (`application/vnd.ms-excel`, `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`)
- Text (`text/plain`)
- CSV (`text/csv`)

:::note
SVG files are blocked for security reasons (potential XSS via embedded scripts).
:::

### Email

**Admin > System Settings > Email** chooses how PUNT sends password reset and verification emails: through your own mail server (SMTP) or the Resend API. The SMTP password and the Resend API key are read from the environment (`EMAIL_SMTP_PASSWORD`, `EMAIL_RESEND_API_KEY`). Links in emails use the [public URL of the deployment](/deployment/overview#public-url).

**Send Test** sends a message with the saved settings. When it fails, the page names the cause:

| Message | What to check |
|---------|---------------|
| Connection refused | Host and port |
| Host not found | Spelling of the host, DNS on the server |
| Authentication failed | Username, `EMAIL_SMTP_PASSWORD` or `EMAIL_RESEND_API_KEY` |
| Certificate not trusted | The mail server's certificate is self-signed, expired or for another name. For a private CA set `NODE_EXTRA_CA_CERTS` |
| No encrypted connection | **Use TLS/SSL** is for port 465. Switch it off for 587 and 25, where the connection is encrypted after it is opened, if the server offers it |
| Timed out | A firewall, a wrong port, or **Use TLS/SSL** switched off for port 465 |
| Sender refused | The From address: the server or your Resend account does not allow it |
| Not sent: the Console provider is for development only | Choose SMTP or Resend |
| Could not be sent | Anything else: see the server log |

The server log has what the mail server answered, without passwords, email addresses or the links in the message.

The **Console (Development)** provider prints emails to the console of a development server. A production server prints and sends nothing with it, and behaves as if email were switched off: no password reset links, no email verification.

### Claude Chat

Users can always use the chat with their own Anthropic API key, which is stored encrypted.

**Allow the Claude CLI provider** (System Settings > Chat) adds a second, experimental provider: users upload their Claude sign-in, and each of their chat messages runs the `claude` program on the PUNT server with it. It is **off by default**. While it is off, PUNT does not offer the provider, accepts no uploads for it and runs nothing; a user who had chosen it is asked to choose the Anthropic API instead, and can remove the stored sign-in.

How the program runs when the provider is on:

- **Tools:** an allow list. It has the tools of PUNT's own MCP server, with the user's MCP API key and so the user's permissions, and no built-in tools. Other MCP servers named in the uploaded file are not connected.
- **Environment:** the path, language, time zone, proxy and certificate settings of the server. No database address, no secrets. If your proxy address contains a password, the program can see it.
- **Configuration:** none of the settings, hooks, plugins, skills or `CLAUDE.md` files of the account PUNT runs under. Settings that the machine's administrator enforces for all users (managed settings) still apply.
- **Files:** a temporary directory for each message, removed afterwards, together with every process it started.

It still runs under the same system account as PUNT, so switch it on only if you trust the people who have an account.

You need:

1. A current version of the Claude CLI (2.1.248 or later) on the `PATH` of the PUNT server. An older one is refused with a message.
2. `PUNT_API_URL` set to the address of this server, when it is not `http://localhost:3000`.
3. Users who want Claude to work with their tickets need an MCP API key (**Profile > MCP**). One generated before this version may have to be generated again.

## Database Operations

Access database operations at `/admin/database` (or via the admin settings page).

:::danger
Database operations are destructive and cannot be undone. Always backup your data before proceeding.
:::

### Export Database

Create a full backup of your PUNT database:

1. Enter an encryption password, twice
2. Click **Export Database**
3. Enter your own password to confirm
4. Download the backup file

The export includes all:
- Users and settings
- Projects, columns, members
- Tickets, labels, sprints, comments and history
- Attachments, the images embedded in descriptions and comments, profile pictures and the custom logo (as files in a ZIP archive)

Not included: conversations of the chat panel, sign-in sessions, password reset and email verification links.

#### What a backup contains, and encryption

A backup has to hold every account's password hash, or nobody could sign in after a restore. It also holds email addresses, API keys (some as hashes, some as stored), webhook secrets and 2FA data.

- **Encryption is the default.** The export asks for a password and encrypts the data with it. You need the same password to import the backup; it cannot be recovered.
- To export without a password, tick **Export without encryption**. Everything in the file is then readable by anyone who has it. This is not offered while any account has 2FA enabled.
- The password encrypts the data (accounts, projects, tickets, settings). The files in the ZIP (attachments, embedded images, profile pictures, the logo) are stored as they are.
- **Store the backup file like a credential**, encrypted or not: on storage only administrators can read, and not in a shared folder, a ticket or an email.

### Import Database

Restore from a previous backup:

1. Select the backup file (`.zip` or `.json`)
2. Click **Import Database** and check the preview
3. Enter the backup's encryption password if it has one, then your own password to confirm
4. Wait for import to complete

The result lists what was restored. A file the backup names but does not carry is reported as missing. If the custom logo is neither in the backup (backups made by earlier versions, and JSON backups, carry no logo file) nor on the server, the default logo is shown and the result says so: upload the logo again under Branding.

A backup file that is incomplete (a download that was cut short) or damaged is refused with a message, and nothing is changed.

:::warning
Import **replaces all existing data**. All current users (except the importer) will be signed out.
:::

### Wipe Database

Completely reset PUNT to a fresh state:

1. Click **Wipe Database**
2. Enter your password
3. Confirm by typing the required phrase
4. A new admin account is created

Use cases:
- Starting fresh in a new environment
- Removing all test data before production

### Wipe Projects Only

Remove all projects while keeping users:

1. Click **Wipe Projects**
2. Enter your password
3. Confirm the action

This removes:
- All projects
- All tickets, sprints, labels
- All columns and attachments

This preserves:
- User accounts
- System settings

## Security Considerations

### Audit Trail

Admin actions are logged, including:
- User creation/deletion
- Permission changes
- Database operations

### Rate Limiting

Admin operations have additional rate limits to prevent abuse. They are counted per admin account, not per browser or network address.

**Reset rate limits** in a user's menu clears everything counted against that user: failed sign-ins and two-factor attempts (counted by username) and failed password confirmations, password and email changes and the other per-account limits (counted by account).

**Clear all rate limits** (the menu of the Users page) clears the counters of every limit for everybody, including those counted per browser for people who are not signed in (registration, password reset requests).

### Session Security

All admin operations require:
- Active session
- System admin role
- Password confirmation for destructive actions
