---
sidebar_position: 3
---

# Projects API

Endpoints for managing projects and project members.

## List Projects

Get all projects the authenticated user has access to.

```http
GET /api/projects
```

### Response

```json
[
  {
    "id": "clx1abc123",
    "name": "My Project",
    "key": "PROJ",
    "description": "Project description",
    "color": "#3B82F6",
    "createdAt": "2024-01-01T00:00:00.000Z",
    "updatedAt": "2024-01-15T10:30:00.000Z"
  }
]
```

## Create Project

Create a new project.

```http
POST /api/projects
```

### Request Body

```json
{
  "name": "My Project",
  "key": "PROJ",
  "description": "Project description",
  "color": "#3B82F6"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | Yes | Project display name |
| `key` | string | Yes | Unique project key (2-10 chars, uppercase) |
| `description` | string | No | Project description |
| `color` | string | No | Hex color code (default: auto-assigned) |

### Response

```json
{
  "id": "clx1abc123",
  "name": "My Project",
  "key": "PROJ",
  "description": "Project description",
  "color": "#3B82F6",
  "createdAt": "2024-01-15T10:30:00.000Z",
  "updatedAt": "2024-01-15T10:30:00.000Z"
}
```

The creating user is automatically assigned as the project owner.

## Get Project

Get a specific project by ID.

```http
GET /api/projects/[projectId]
```

### Response

```json
{
  "id": "clx1abc123",
  "name": "My Project",
  "key": "PROJ",
  "description": "Project description",
  "color": "#3B82F6",
  "createdAt": "2024-01-01T00:00:00.000Z",
  "updatedAt": "2024-01-15T10:30:00.000Z"
}
```

**Required Role**: Project member

## Update Project

Update project details.

```http
PATCH /api/projects/[projectId]
```

### Request Body

```json
{
  "name": "Updated Project Name",
  "description": "New description",
  "color": "#EF4444"
}
```

**Required Role**: Project admin or owner

:::note
The project key cannot be changed after creation.
:::

## Delete Project

Permanently delete a project and all associated data.

```http
DELETE /api/projects/[projectId]
```

**Required Role**: Project owner only

:::danger
This action is irreversible. All tickets, sprints, and history will be deleted.
:::

## Project Columns

### List Columns

Get all columns for a project's board.

```http
GET /api/projects/[projectId]/columns
```

### Response

```json
[
  {
    "id": "clx1col1",
    "name": "To Do",
    "order": 0
  },
  {
    "id": "clx1col2",
    "name": "In Progress",
    "order": 1
  },
  {
    "id": "clx1col3",
    "name": "Done",
    "order": 2
  }
]
```

If no columns exist, default columns (To Do, In Progress, Done) are automatically created.

### Delete Column

```http
DELETE /api/projects/[projectId]/columns/[columnId]?moveTicketsTo=[columnId]
```

**Required Permission**: `board.manage`

`moveTicketsTo` is required when the column has tickets; they go to the bottom of that column. Without it the answer is `400` with the number of tickets:

```json
{ "error": "Column has 3 ticket(s). Provide moveTicketsTo parameter.", "ticketCount": 3 }
```

### Response

```json
{ "success": true, "movedTicketIds": ["clx1tkt1", "clx1tkt2", "clx1tkt3"] }
```

## Project Members

### List Members

Get all members of a project.

```http
GET /api/projects/[projectId]/members
```

### Response

```json
[
  {
    "id": "clx1mem1",
    "userId": "clx1user1",
    "projectId": "clx1abc123",
    "role": "owner",
    "user": {
      "id": "clx1user1",
      "username": "johndoe",
      "name": "John Doe",
      "avatar": "/uploads/avatars/abc.webp"
    }
  },
  {
    "id": "clx1mem2",
    "userId": "clx1user2",
    "projectId": "clx1abc123",
    "role": "member",
    "user": {
      "id": "clx1user2",
      "username": "janedoe",
      "name": "Jane Doe",
      "avatar": null
    }
  }
]
```

Email addresses are not part of this response, except for system admins, who
also get `user.email`.

### Add Member

```http
POST /api/projects/[projectId]/members
```

Requires the `members.manage` permission.

```json
{
  "identifier": "janedoe",
  "roleId": "clx1role2"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `identifier` | string | The person's exact username or exact email address (case is ignored; a part of either does not match) |
| `userId` | string | Alternative to `identifier`: the user's id |
| `roleId` | string | A role of this project |

For everyone but system admins this request cannot be used to find out which
accounts exist: an unknown name, a disabled account and the email address of
someone who is already a member all get the same `404`, and such misses are
limited to 10 per 15 minutes per person (`429` after that).

### Users Who Can Be Added

```http
GET /api/projects/[projectId]/available-users?search=...
```

Requires the `members.manage` permission.

```json
{
  "mode": "exact",
  "users": []
}
```

| `mode` | Meaning |
|--------|---------|
| `exact` | There is no list. Returned to project owners: PUNT lets anyone register, so they add people by exact username or email address (see above). `users` is always empty. |
| `browse` | `users` holds up to 20 active users who are not members yet. Returned to system admins, with `email`, and searchable by name, username or email address. |

### Member Roles

| Role | Permissions |
|------|-------------|
| `owner` | Full control, delete project, manage all members |
| `admin` | Update project, manage members (except owner) |
| `member` | View and edit tickets, sprints, labels |

### Roles and Permission Overrides

The role endpoints (`POST /api/projects/[projectId]/roles`,
`PATCH` and `DELETE /api/projects/[projectId]/roles/[roleId]`,
`POST .../roles/reorder`, `POST .../roles/reset-defaults`) and the `overrides`
field of `PATCH /api/projects/[projectId]/members/[memberId]` need the
`members.admin` permission. For anyone who is not a system admin it is bounded
by their rank and their own permissions:

| Request | Allowed when | Otherwise |
|---------|--------------|-----------|
| Create a role | Every permission of the new role is one you hold | `403` with `permissions`: the ones you may not give |
| Edit or delete a role | The role ranks below yours (an Owner: also the Owner role) | `403` |
| Add permissions to a role | You hold each added permission. Permissions the role already had may stay or be removed | `403` with `permissions` |
| Reorder roles | `roleIds` names every role of the project once (`400` otherwise), and only roles below yours change place, among the places below yours | `403` |
| Reset roles to defaults | You are an Owner | `403` |
| Set a member's `overrides` | The member ranks below you (an Owner: any member), or is yourself, and you hold each added permission | `403` |

The Owner role cannot be renamed or deleted, and no other role can be called
"Owner" in any case (`400`). The same holds for the default roles of new projects
(`PATCH /api/admin/settings/roles`), where two roles of one name are refused too.

`POST .../roles/reset-defaults` finds the built-in roles by what they are, not by
their place: members keep their role whatever order the roles were in.

Requests that change the roles or members of one project are taken one at a time,
and each is decided by the ranks and permissions the one before it left.

## Project Labels

### List Labels

```http
GET /api/projects/[projectId]/labels
```

### Response

```json
[
  {
    "id": "clx1lbl1",
    "name": "bug",
    "color": "#EF4444"
  },
  {
    "id": "clx1lbl2",
    "name": "feature",
    "color": "#22C55E"
  }
]
```

### Create Label

```http
POST /api/projects/[projectId]/labels
```

### Request Body

```json
{
  "name": "documentation",
  "color": "#3B82F6"
}
```

If `color` is not provided, a color is automatically assigned.

### Update Label

```http
PATCH /api/projects/[projectId]/labels/[labelId]
```

Requires the `labels.manage` permission, like creating and deleting a label.

### Request Body

```json
{
  "name": "docs",
  "color": "#22C55E"
}
```

Both fields are optional, but at least one is required. `name` has 1 to 50
characters (spaces around it are removed) and `color` is a six-digit hex color.
The label keeps its `id` and stays on its tickets. The response is the updated
label.

| Status | Reason |
|--------|--------|
| `400` | Invalid `name` or `color`, or neither given |
| `403` | No `labels.manage` permission in the project |
| `404` | The project has no label with this id |
| `409` | Another label of the project has this name (upper and lower case count as the same); nothing is changed |

### Delete Label

```http
DELETE /api/projects/[projectId]/labels/[labelId]
```

## Real-time Events

Subscribe to project events via Server-Sent Events:

```http
GET /api/projects/[projectId]/events
```

### Event Types

| Event | Description |
|-------|-------------|
| `ticket.created` | New ticket created |
| `ticket.updated` | Ticket fields changed |
| `ticket.moved` | Ticket moved between columns |
| `ticket.deleted` | Ticket deleted |
| `label.created` | New label created |
| `label.updated` | Label renamed or recoloured |
| `label.deleted` | Label deleted |

### Event Format

```json
{
  "type": "ticket.created",
  "data": {
    "id": "clx1tkt1",
    "title": "New ticket",
    "type": "Task"
  },
  "tabId": "abc123"
}
```

The `tabId` field identifies the originating browser tab to prevent event echoing.
