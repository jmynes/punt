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
| **Max Image Size** | Maximum size for image uploads | 5 MB |
| **Max Video Size** | Maximum size for video uploads | 50 MB |
| **Max Document Size** | Maximum size for document uploads | 10 MB |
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

## Database Operations

Access database operations at `/admin/database` (or via the admin settings page).

:::danger
Database operations are destructive and cannot be undone. Always backup your data before proceeding.
:::

### Export Database

Create a full backup of your PUNT database:

1. Click **Export Database**
2. Enter your password to confirm
3. Download the backup file

The export includes all:
- Users and settings
- Projects, columns, members
- Tickets, labels, sprints
- Attachments metadata

### Import Database

Restore from a previous backup:

1. Click **Import Database**
2. Select the backup file
3. Enter your password to confirm
4. Wait for import to complete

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
