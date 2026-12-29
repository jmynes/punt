---
sidebar_position: 1
---

# Authentication

PUNT uses a secure authentication system built on NextAuth.js v5. This guide covers registration, login, and account management.

## Registration

New users can register at `/register` with the following requirements:

### Username Requirements
- 3-30 characters
- Alphanumeric characters, dashes, and underscores only
- Must be unique (case-insensitive)

### Password Requirements
- Minimum 12 characters
- At least 1 uppercase letter
- At least 1 lowercase letter
- At least 1 number

### Email
- Optional but recommended for password recovery
- Must be unique if provided

## Login

Users can log in at `/login` using either:
- **Username** + Password
- **Email** + Password

### Session Management

- Sessions are stored as JWTs in HTTP-only cookies
- Sessions persist across browser restarts
- Changing your password invalidates all existing sessions
- Enabling or disabling two-factor authentication signs out your other sessions; the one you are using stays signed in

### Two-Factor Authentication

Set up two-factor authentication (2FA) under **Profile > Security**. Every change to it asks for your password, so that somebody who gets hold of a signed-in browser cannot bind your account to their own authenticator:

- **Enabling** asks for your password before the QR code is shown. One confirmation covers the setup (showing the code and entering the first code from your authenticator app) for 5 minutes; if you take longer, you are asked again.
- **Disabling** and **regenerating recovery codes** ask for your password and a current code (or a recovery code).

After 5 wrong passwords, confirmations are refused for up to 15 minutes.

## Account Settings

### Profile Management

Access your profile settings at `/profile`:

- **Display Name**: Update how your name appears across PUNT
- **Avatar**: Upload a profile picture (WebP conversion, max 2MB)
- **Email**: Change your email address (requires password confirmation)
- **Password**: Update your password (requires current password)

### Account Deletion

You can permanently delete your account from the profile page:

1. Navigate to Profile Settings
2. Click "Delete Account"
3. Enter your password
4. Type the confirmation phrase
5. Confirm deletion

:::warning
Account deletion is permanent and cannot be undone. All your data will be removed.
:::

What is removed with the account: your project memberships, comments, watch entries, chat history and MCP API key. Content that belongs to a project stays there without your name: tickets you reported or were assigned to, their activity history and files you attached.

The only active system administrator cannot delete their account; make another user an administrator first.

You also cannot delete your account while you are the only owner of a project, whether or not it has other members: the project would be left with nobody who can manage it. The message names the projects. Make another member an owner, or delete the project, then delete your account.

## Admin Features

System administrators have additional capabilities:

- View and manage all users
- Enable/disable user accounts
- Grant or revoke admin privileges
- Configure system settings

Access the admin panel at `/admin` (requires system admin role).

## Security Features

PUNT implements several security measures:

| Feature | Description |
|---------|-------------|
| Password Hashing | bcryptjs with 12 salt rounds |
| Rate Limiting | Login: 10 attempts per 15 minutes |
| Session Invalidation | Password changes invalidate all sessions; enabling or disabling 2FA signs out all other sessions |
| Soft Delete | Disabled accounts can be restored |
| CSRF Protection | Built into NextAuth.js |
