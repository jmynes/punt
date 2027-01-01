---
sidebar_position: 2
---

# Authentication API

PUNT uses NextAuth.js for authentication. This section covers the authentication-related endpoints.

## Register a New User

Create a new user account.

```http
POST /api/auth/register
```

### Request Body

```json
{
  "username": "johndoe",
  "email": "john@example.com",
  "password": "SecurePass123",
  "name": "John Doe"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `username` | string | Yes | 3-30 characters, alphanumeric/dash/underscore |
| `email` | string | No | Valid email address, must be unique |
| `password` | string | Yes | Min 12 chars, 1 upper, 1 lower, 1 number |
| `name` | string | No | Display name |

### Response

```json
{
  "id": "clx1abc123",
  "username": "johndoe",
  "email": "john@example.com",
  "name": "John Doe",
  "isSystemAdmin": false
}
```

### Errors

| Status | Error | Description |
|--------|-------|-------------|
| `400` | Validation failed | Invalid input data |
| `400` | Username already taken | Username exists |
| `400` | Email already registered | Email exists |
| `429` | Rate limit exceeded | Too many registration attempts |

## Login

Authenticate and create a session.

```http
POST /api/auth/callback/credentials
```

### Request Body

```json
{
  "username": "johndoe",
  "password": "SecurePass123"
}
```

Or login with email:

```json
{
  "username": "john@example.com",
  "password": "SecurePass123"
}
```

### Response

On success, a session cookie is set in the response headers.

```http
Set-Cookie: next-auth.session-token=...; Path=/; HttpOnly; SameSite=Lax
```

## Get Current Session

Check if the user is authenticated and get session details.

```http
GET /api/auth/session
```

### Response

```json
{
  "user": {
    "id": "clx1abc123",
    "name": "John Doe",
    "email": "john@example.com",
    "isSystemAdmin": false
  },
  "expires": "2024-02-15T10:30:00.000Z"
}
```

Returns an empty object `{}` if not authenticated.

## Logout

End the current session.

```http
POST /api/auth/signout
```

### Request Body

```json
{
  "callbackUrl": "/"
}
```

### Response

The session cookie is cleared and the user is redirected to the callback URL.

Signing out ends the session on the server as well: a copy of the session
cookie made before the sign-out is refused afterwards (`401` from the API), and
so is any password confirmation that was made in that session. Other sessions
of the same user (another browser or device) stay signed in.

A session lasts 30 days from sign-in, or from the last time the app was open in
the browser: an open tab renews it when it loads, when it regains focus and
once an hour.

## Verify Credentials

Check your own password without changing anything. Requires a system admin
session; it checks the password of the signed-in user.

```http
POST /api/auth/verify-credentials
```

### Request Body

```json
{
  "password": "SecurePass123"
}
```

`username` is optional; when sent, it must be your own.

### Response

```json
{
  "verified": true
}
```

A wrong password is answered with `401`. Wrong passwords count toward the limit
that all password confirmations share (5 failed attempts per 15 minutes per
user); after that the answer is `429`.

## User Profile Endpoints

### Get Current User Profile

```http
GET /api/me
```

### Response

```json
{
  "id": "clx1abc123",
  "username": "johndoe",
  "email": "john@example.com",
  "name": "John Doe",
  "avatar": "/uploads/avatars/abc123.webp",
  "isSystemAdmin": false,
  "createdAt": "2024-01-01T00:00:00.000Z"
}
```

### Update Profile

```http
PATCH /api/me
```

### Request Body

```json
{
  "name": "John Smith"
}
```

### Change Email

```http
PATCH /api/me/email
```

### Request Body

```json
{
  "email": "newemail@example.com",
  "password": "CurrentPassword123"
}
```

### Change Password

```http
PATCH /api/me/password
```

### Request Body

```json
{
  "currentPassword": "OldPassword123",
  "newPassword": "NewSecurePass456"
}
```

:::note
Changing your password invalidates all existing sessions, requiring re-authentication on all devices.
:::

## Avatar Management

### Upload Avatar

```http
POST /api/me/avatar
Content-Type: multipart/form-data
```

| Field | Type | Description |
|-------|------|-------------|
| `file` | File | Image file (JPEG, PNG, GIF, WebP), max 2MB |

Images are automatically:
- Resized to 256x256
- Converted to WebP format
- Stripped of metadata

### Delete Avatar

```http
DELETE /api/me/avatar
```

## Delete Account

Permanently delete the user account.

```http
DELETE /api/me/account
```

### Request Body

```json
{
  "password": "CurrentPassword123",
  "confirmation": "delete my account"
}
```

Send `totpCode` (and `isRecoveryCode: true` for a recovery code) as well if the
account has two-factor authentication.

| Status | Meaning |
|--------|---------|
| `400` | The only active system administrator, or the only owner of a project (the response then carries `projectKeys`; hand the projects over or delete them first) |
| `401` | Wrong password, or a missing or wrong two-factor code |
| `429` | Too many attempts (3 per hour per user; refused attempts that never reach the deletion are counted, a refusal for the reasons under `400` is not) |

:::danger
Account deletion is permanent and cannot be undone.
:::

## Two-Factor Authentication

Every change to two-factor authentication needs the account's password.

| Endpoint | Body | Confirmation |
|----------|------|--------------|
| `POST /api/me/2fa/setup` | `{ "password" }` | Password in the request, **or** a confirmation made with `POST /api/me/reauth` (`{ "purpose": "2fa-setup", "password" }`) |
| `POST /api/me/2fa/verify` | `{ "code", "password" }` | The same as setup: one `2fa-setup` confirmation covers both steps for 5 minutes |
| `POST /api/me/2fa/disable` | `{ "password", "totpCode", "isRecoveryCode"? }` | Password and a current code (or a recovery code) in the request |
| `POST /api/me/2fa/recovery-codes/regenerate` | `{ "password", "totpCode", "isRecoveryCode"? }` | Password and a current code (or a recovery code) in the request |

A request without the password it needs is answered with `400` and
`"reauthRequired": true`; a wrong password or code with `401`. Wrong passwords
and codes count toward the limit all password confirmations share (5 failed
attempts per 15 minutes per user).

The `2fa-setup` confirmation is an HTTP-only cookie that belongs to the browser
session that made it; it ends when two-factor authentication is switched on,
when you sign out and when the password changes. A request authenticated with
an API key sends `password` with each step instead.
