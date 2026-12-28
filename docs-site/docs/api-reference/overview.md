---
sidebar_position: 1
---

# API Overview

PUNT provides a RESTful API for integrating with external tools and automating workflows.

## Base URL

All API endpoints are relative to your PUNT instance:

```
https://your-punt-instance.com/api
```

For local development:

```
http://localhost:3000/api
```

## Authentication

Most API endpoints require authentication. PUNT uses session-based authentication with cookies.

### Getting a Session

1. Make a POST request to `/api/auth/callback/credentials` with your username and password
2. The response will set a session cookie
3. Include this cookie in subsequent requests

See [Authentication API](/api-reference/authentication) for detailed examples.

## Request Format

### Headers

```http
Content-Type: application/json
Cookie: next-auth.session-token=<your-session-token>
```

### Body

Request bodies should be JSON-encoded:

```json
{
  "title": "My new ticket",
  "type": "Task",
  "priority": "Medium"
}
```

## Response Format

### Success Response

```json
{
  "id": "abc123",
  "title": "My new ticket",
  "type": "Task",
  "priority": "Medium",
  "createdAt": "2024-01-15T10:30:00.000Z",
  "updatedAt": "2024-01-15T10:30:00.000Z"
}
```

### Error Response

```json
{
  "error": "Validation failed",
  "details": [
    {
      "field": "title",
      "message": "Title is required"
    }
  ]
}
```

## HTTP Status Codes

| Code | Description |
|------|-------------|
| `200` | Success |
| `201` | Created |
| `400` | Bad Request - Invalid input |
| `401` | Unauthorized - Authentication required |
| `403` | Forbidden - Insufficient permissions |
| `404` | Not Found - Resource doesn't exist |
| `429` | Too Many Requests - Rate limit exceeded |
| `500` | Internal Server Error |

## Rate Limiting

API endpoints are rate-limited to prevent abuse:

| Endpoint | Limit | Counted per |
|----------|-------|-------------|
| Login | 10 failed attempts per 15 minutes | Username |
| Registration | 5 requests per hour | Client |
| Password change, email change | 5 requests per 15 minutes | User |
| Password confirmation before a sensitive action | 5 failed attempts per 15 minutes, shared by all such endpoints | User |
| Account deletion | 3 attempts per hour | User |
| Project creation | 10 per hour | User |
| General API | Varies by endpoint | |

Where the request is authenticated, the limit belongs to the user: it does not
depend on the request headers or the network address.

A request over the limit is answered with `429` and says when to try again:

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 870
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 2026-01-15T10:14:30.000Z
```

```json
{
  "error": "Too many requests. Please try again in 15 minutes.",
  "retryAfter": "2026-01-15T10:14:30.000Z"
}
```

| Header | Value |
|--------|-------|
| `Retry-After` | Seconds until the limit resets |
| `X-RateLimit-Remaining` | Requests left in the current window (`0` on a `429`) |
| `X-RateLimit-Reset` | When the window ends, as an ISO 8601 timestamp |

These headers are sent on `429` responses only. `retryAfter` in the body is the
same timestamp as `X-RateLimit-Reset`.

## Real-time Events

PUNT provides Server-Sent Events (SSE) endpoints for real-time updates:

- `/api/projects/[projectId]/events` - Project events (tickets, labels)
- `/api/projects/events` - Project list events
- `/api/users/events` - User profile events

See [Real-time Events API](/api-reference/realtime) for detailed SSE documentation.

## API Sections

- [Authentication](/api-reference/authentication) - Login, registration, session management
- [Projects](/api-reference/projects) - Project CRUD operations
- [Tickets](/api-reference/tickets) - Ticket management
- [Sprints](/api-reference/sprints) - Sprint planning and management
- [Admin](/api-reference/admin) - User management and system settings (admin only)
- [File Upload](/api-reference/upload) - File upload configuration and handling
- [Real-time Events](/api-reference/realtime) - Server-Sent Events for live updates
