---
sidebar_position: 6
---

# Admin API

Administrative endpoints for user management, system settings, and database operations. All endpoints require system admin authentication.

## User Management

### List Users

Get all users with optional filtering.

```http
GET /api/admin/users
```

#### Query Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `search` | string | Search by username, name, or email |
| `status` | string | Filter by `active` or `disabled` |
| `role` | string | Filter by `admin` or `user` |
| `sortBy` | string | Sort field: `username`, `name`, `email`, `createdAt` |
| `sortOrder` | string | Sort direction: `asc` or `desc` |

#### Response

```json
[
  {
    "id": "clx1user1",
    "username": "johndoe",
    "email": "john@example.com",
    "name": "John Doe",
    "avatar": "/uploads/avatars/abc.webp",
    "isSystemAdmin": false,
    "isActive": true,
    "createdAt": "2024-01-01T00:00:00.000Z"
  }
]
```

### Create User

Create a new user account (bypasses registration).

```http
POST /api/admin/users
```

#### Request Body

```json
{
  "username": "newuser",
  "email": "new@example.com",
  "name": "New User",
  "password": "SecurePass123",
  "isSystemAdmin": false,
  "confirmPassword": "AdminPassword123"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `username` | string | Yes | 3-30 chars, alphanumeric/dash/underscore |
| `email` | string | No | Valid email, must be unique |
| `name` | string | No | Display name |
| `password` | string | Yes | New user's password |
| `isSystemAdmin` | boolean | No | Grant admin privileges |
| `confirmPassword` | string | Yes | Your admin password for confirmation |
| `totpCode` | string | If you have 2FA | Your 2FA code (with `isRecoveryCode: true` for a recovery code) |

### Get User

Get a specific user by username.

```http
GET /api/admin/users/[username]
```

### Update User

Update user details.

```http
PATCH /api/admin/users/[username]
```

#### Request Body

```json
{
  "name": "Updated Name",
  "email": "newemail@example.com",
  "isSystemAdmin": true,
  "isActive": false,
  "confirmPassword": "YourAdminPassword"
}
```

All fields are optional. Only include fields you want to update.

| Field | Type | Description |
|-------|------|-------------|
| `name` | string | Display name |
| `email` | string | Email address, must be unique |
| `isSystemAdmin` | boolean | Grant or remove admin privileges |
| `isActive` | boolean | Enable or disable the account |
| `password` | string | Set a new password for the user |
| `confirmPassword` | string | Your own password (see below) |
| `totpCode` | string | Your 2FA code, if your account has 2FA enabled |
| `isRecoveryCode` | boolean | `true` when `totpCode` is one of your recovery codes |

#### Confirmation

Changing `isSystemAdmin`, `isActive`, `password` or `email` requires you to
confirm your own credentials. There is no way to opt out of this in the request.
Changing only `name` needs no confirmation.

- `isSystemAdmin` and `isActive`: send `confirmPassword` (and `totpCode` if you
  have 2FA) with the request, **or** confirm once with
  [`POST /api/me/reauth`](#confirm-credentials-for-a-batch) and send the changes
  without credentials while that confirmation is valid.
- `password` and `email`: `confirmPassword` (and `totpCode`) must be in the
  request itself. (An address is where password reset links are sent.)

A request without the confirmation it needs is answered with:

```json
{
  "error": "Password is required to confirm this action",
  "reauthRequired": true
}
```

#### Restrictions

- The last active system administrator cannot be demoted, disabled or deleted
  (`400`), whoever asks and however many requests arrive at once
- Cannot disable your own account

### Confirm Credentials for a Batch

Confirm your password once, then make several user changes (bulk enable/disable,
bulk make/remove admin, undo and redo) without sending it with each one.

```http
POST /api/me/reauth
```

#### Request Body

```json
{
  "purpose": "admin-users",
  "password": "YourAdminPassword",
  "totpCode": "123456"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `purpose` | string | Yes | `admin-users` (system admins only) |
| `password` | string | Yes | Your password |
| `totpCode` | string | If you have 2FA | A code from your authenticator app, or a recovery code |
| `isRecoveryCode` | boolean | No | `true` when `totpCode` is a recovery code |

#### Response

```json
{
  "success": true,
  "purpose": "admin-users",
  "expiresAt": "2026-01-15T10:35:00.000Z"
}
```

The response sets an HTTP-only, `SameSite=Strict` cookie. Until `expiresAt`
(5 minutes after the confirmation; it is not extended by use),
`PATCH /api/admin/users/[username]` accepts `isSystemAdmin` and `isActive`
changes from the same browser session without credentials.

- The confirmation is valid only for the user and the browser session that made
  it. It ends when you sign out and when your password is changed or reset.
- It needs a browser session: a request authenticated with an API key alone gets
  `400`, and must send `confirmPassword` with each change instead.
- It does not cover creating or deleting users, changing a user's email address,
  resetting a password or 2FA, or the database operations: those need the
  credentials in the request every time.

### Delete User

Permanently delete a user.

```http
DELETE /api/admin/users/[username]?permanent=true
```

Without `permanent=true` the account is disabled instead of deleted.

#### Request Body

```json
{
  "confirmPassword": "YourAdminPassword"
}
```

Send `totpCode` (and `isRecoveryCode`) as well if your account has 2FA enabled.

A permanent delete is refused with `400` when the user is the last active system
administrator, or the only owner of a project. In the second case the response
names the projects:

```json
{
  "error": "This user is the only owner of project PUNT. Make another member an owner or delete the project first.",
  "projectKeys": ["PUNT"]
}
```

:::danger
User deletion is permanent. The account and everything private to it are removed; the user's comments, reported tickets and activity stay, attributed to a record of the deleted account (see [Deleted Accounts](#deleted-accounts)).
:::

### Delete Several Users

Permanently delete several users with one request and one confirmation.

```http
DELETE /api/admin/users
```

#### Request Body

```json
{
  "usernames": ["alice", "bob"],
  "confirmPassword": "YourAdminPassword"
}
```

Up to 100 usernames. Send `totpCode` (and `isRecoveryCode`) as well if your
account has 2FA enabled: a code confirms one request, which is why this is one
request and not one per user. A confirmation made with `POST /api/me/reauth`
does not cover it.

#### Response

`200`, with one entry per user in the order asked for. Users that could not be
deleted do not hold back the others:

```json
{
  "results": [
    { "username": "alice", "deleted": true, "id": "clx1..." },
    {
      "username": "bob",
      "deleted": false,
      "error": "This user is the only owner of project PUNT. Make another member an owner or delete the project first.",
      "projectKeys": ["PUNT"]
    }
  ]
}
```

If your own account is among them it is taken last.


### Deleted Accounts

When an account is deleted, a record of it is kept so that the user's comments and ticket history still say who wrote them. Project endpoints return a deleted user by name only, to every reader:

| Endpoint | Field | Value |
|---|---|---|
| Comments | `author` is `null`, `deletedAuthor` | `{ "id": "...", "name": "Jane Doe" }` |
| Activity | `user` is `null`, `deletedUser` | same |
| Tickets (get, list, search) | `creator` is `null`, `deletedCreator` | same |

`name` is `null` once the record was erased. The fields are `null` for users who still have an account. The username, email address and dates are returned by the endpoints below only.

#### List Deleted Accounts

```http
GET /api/admin/deleted-users
```

Requires a system administrator. Newest deletion first.

```json
[
  {
    "id": "clx...",
    "name": "Jane Doe",
    "username": "jane",
    "email": "jane@example.com",
    "avatarColor": "#3b82f6",
    "joinedAt": "2025-03-04T05:06:07.000Z",
    "deletedAt": "2026-06-01T12:00:00.000Z",
    "deletedByName": null
  }
]
```

`deletedByName` is the name of the administrator who deleted the account, or `null` when the user deleted it.

#### Erase a Record

```http
DELETE /api/admin/deleted-users/[id]
```

Requires a system administrator and their password in the request (a 2FA code too, if the account has 2FA):

```json
{ "confirmPassword": "...", "totpCode": "123456" }
```

Removes the record. The user's comments and history stay and name nobody (`name: null`, shown as "Deleted user"). `404` when there is no such record. This cannot be undone.

### Reset a User's Rate Limits

```http
DELETE /api/admin/users/[username]/rate-limits
```

Clears every rate limit counted against the user: those kept under the username
(sign-in, two-factor sign-in) and those kept under the account (password
confirmations, password and email changes, and the other per-user limits).
Answers `{ "success": true, "deleted": <number of counters> }`.

### Clear All Rate Limits

```http
DELETE /api/admin/rate-limits
```

Clears the counters of every rate limit, for all users and clients. Answers
`{ "success": true, "deleted": <number of counters> }`.

## System Settings

### Get Settings

Retrieve current system settings.

```http
GET /api/admin/settings
```

#### Response

```json
{
  "id": "system-settings",
  "maxImageSizeMB": 10,
  "maxVideoSizeMB": 100,
  "maxDocumentSizeMB": 25,
  "maxAttachmentsPerTicket": 20,
  "allowedImageTypes": ["image/jpeg", "image/png", "image/gif", "image/webp"],
  "allowedVideoTypes": ["video/mp4", "video/webm", "video/ogg", "video/quicktime"],
  "allowedDocumentTypes": ["application/pdf", "text/plain", "text/csv"]
}
```

### Update Settings

Update system settings.

```http
PATCH /api/admin/settings
```

#### Request Body

```json
{
  "maxImageSizeMB": 20,
  "maxAttachmentsPerTicket": 30
}
```

| Field | Type | Description |
|-------|------|-------------|
| `maxImageSizeMB` | number | Max image size in MB |
| `maxVideoSizeMB` | number | Max video size in MB |
| `maxDocumentSizeMB` | number | Max document size in MB |
| `maxAttachmentsPerTicket` | number | Max attachments per ticket |
| `allowedImageTypes` | string[] | Allowed image MIME types |
| `allowedVideoTypes` | string[] | Allowed video MIME types |
| `allowedDocumentTypes` | string[] | Allowed document MIME types |
| `claudeCliChatEnabled` | boolean | Whether users may choose the Claude CLI chat provider (default `false`) |

### Send a Test Email

```http
POST /api/admin/settings/email/test
```

```json
{ "email": "you@example.com" }
```

Sends a message with the saved email settings. `400` when email is not
configured. When the message could not be sent the answer is `500` with a
sentence for the admin and the cause:

```json
{
  "error": "Connection refused: nothing accepts mail at that address. Check the host and the port.",
  "cause": "connection_refused"
}
```

`cause` is one of `connection_refused`, `host_not_found`, `auth_failed`,
`certificate_untrusted`, `tls_failed`, `timed_out`, `sender_refused`,
`development_only` (the Console provider on a production server) and `other`.
What the mail server answered is in the server log only.

## Database Operations

All database operations require password confirmation and are destructive.

### Export Database

Create a full database backup.

```http
POST /api/admin/database/export
```

#### Request Body

```json
{
  "confirmPassword": "YourAdminPassword",
  "password": "encryption password for the backup",
  "includeAttachments": true,
  "includeAvatars": true
}
```

| Field | Type | Description |
|-------|------|-------------|
| `confirmPassword` | string | Your admin password (`totpCode` as well if your account has 2FA) |
| `password` | string | Optional. Encrypts the data of the backup. Required when any account has 2FA |
| `includeAttachments` | boolean | Include attachments and embedded images as files |
| `includeAvatars` | boolean | Include profile pictures as files |
| `includeComments`, `includeActivities` | boolean | Default `true` |
| `excludeProjectIds` | string[] | Projects to leave out |

#### Response

A file download: a ZIP archive when files are included (`backup.json` plus the files, and the custom logo if there is one), otherwise JSON.

Without `password` the backup is not encrypted and contains every account's password hash and email address, API keys and webhook secrets in readable form. The web interface asks for a password by default; a script that calls this endpoint should send one too. Store the file like a credential either way. The password encrypts the data only: files in a ZIP are stored as they are.

### Import Database

Restore from a backup file.

```http
POST /api/admin/database/import
Content-Type: application/json
```

| Field | Type | Description |
|-------|------|-------------|
| `content` | string | The backup file (ZIP or JSON), base64 encoded |
| `decryptionPassword` | string | The backup's encryption password, if it has one |
| `confirmPassword` | string | Your admin password (`totpCode` as well if your account has 2FA) |
| `confirmText` | string | `REPLACE ALL DATA` |

`POST /api/admin/database/preview` takes `content` and `decryptionPassword` and answers with what the backup contains, without changing anything.

#### Response

```json
{
  "success": true,
  "counts": {
    "users": 5,
    "projects": 3,
    "tickets": 42,
    "sprints": 8
  },
  "files": {
    "attachmentsRestored": 12,
    "uploadsRestored": 4,
    "avatarsRestored": 3,
    "logoRestored": true,
    "logoMissing": false,
    "missingFiles": [],
    "rejectedFiles": []
  },
  "twoFactorResets": []
}
```

`logoMissing` is `true` when the settings of the backup name a custom logo whose file is neither in the backup nor on the server; the logo setting is then reset to the default logo.

A file that cannot be imported is answered with `400` and a message, and nothing is changed: not a backup, a wrong encryption password, an empty file, or an incomplete or damaged ZIP archive (`The backup file is damaged or incomplete. Download it again or use another copy.`).

:::warning
Import replaces all existing data. All users will be signed out.
:::

### Wipe Database

Completely reset the database.

```http
POST /api/admin/database/wipe
```

#### Request Body

```json
{
  "confirmPassword": "YourAdminPassword",
  "confirmation": "wipe all data"
}
```

#### Response

```json
{
  "success": true,
  "newAdminCredentials": {
    "username": "admin",
    "temporaryPassword": "generated-temp-password"
  }
}
```

A new admin account is created after wipe.

:::danger
This permanently deletes all data including users, projects, and tickets.
:::

### Wipe Projects Only

Remove all projects while keeping users.

```http
POST /api/admin/database/wipe-projects
```

#### Request Body

```json
{
  "confirmPassword": "YourAdminPassword"
}
```

#### Response

```json
{
  "success": true,
  "wiped": {
    "projects": 3,
    "tickets": 42,
    "sprints": 8
  }
}
```

This preserves:
- User accounts and passwords
- System settings

## Error Responses

### 401 Unauthorized

```json
{
  "error": "Authentication required"
}
```

### 403 Forbidden

```json
{
  "error": "System admin access required"
}
```

### 400 Bad Request

```json
{
  "error": "Invalid password confirmation"
}
```

Or for self-modification restrictions:

```json
{
  "error": "Cannot disable your own account"
}
```
