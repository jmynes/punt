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

When email verification is switched on, PUNT sends a link to confirm the address. The link works whether or not you are signed in. So does the link for resetting a forgotten password; the page names the account it is for, and the reset signs that account out everywhere.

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
Account deletion is permanent and cannot be undone. Your account and everything private to it are removed. What you wrote in projects stays, under your name.
:::

What is removed with the account: your password and two-factor settings, sessions, project memberships, watch entries, chat history, avatar and MCP API key. You can no longer sign in, and your username and email address can be registered again by somebody else.

What stays, **with your name on it**: the comments you wrote, the tickets you reported, the changes you made to tickets (their activity history) and the files you attached. Everybody who can see that content still sees the name you had, marked as a deleted user. They do not see your username or email address.

PUNT also keeps a record of the deleted account: your name, username, email address, and the dates the account was created and deleted. Only system administrators can see it. An administrator can erase that record on request (Admin > Users > Deleted accounts); your comments and history then stay without any name, labelled "Deleted user". If you want that, ask an administrator before or after you delete your account.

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
