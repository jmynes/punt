---
sidebar_position: 2
---

# Projects

Projects are the top-level containers for organizing your work in PUNT. Each project has its own board, backlog, and sprints.

## Creating a Project

1. Click the **+ New Project** button in the sidebar
2. Enter a project name
3. Choose a unique project key (e.g., "PUNT", "WEB", "API")
4. Select a color for visual identification
5. Add an optional description

### Project Keys

Project keys are used to generate ticket identifiers:
- Must be unique across all projects
- Typically 2-5 uppercase letters
- Example: Project key "PUNT" creates tickets like PUNT-1, PUNT-2, etc.

## Project Roles

PUNT supports three membership roles:

| Role | Permissions |
|------|-------------|
| **Owner** | Full control, can delete project, manage all members |
| **Admin** | Can update project settings, manage members (except owner) |
| **Member** | Can view and edit tickets, sprints, and labels |

### Managing Members

Project admins and owners can:
- Add members by their exact username or the exact email address of their account
- Change member roles
- Remove members from the project

You can give out only roles below your own, and change or remove only members
below you. Owners are the exception: an owner can make another member an owner,
and can demote or remove another owner. A project always keeps at least one
owner, so the last owner cannot be demoted, removed or leave.

To add someone, open **Project Settings > Members > Add Member** and type the
person's username or email address. It has to match exactly: PUNT does not
show project owners a list of all users, and does not say whether a name it
could not add exists. Ask the person for their username. System admins can
search and pick from all users instead.

### Roles and Permissions

**Project Settings > Roles** lists the project's roles, highest first, and what
each may do. Editing roles needs the "Manage roles and permissions" permission
(`members.admin`), which only Owners have by default. It is bounded by your own
rank and by what you may do yourself:

- You can edit, delete and reorder only roles that rank below your own, and a
  role you create starts at the bottom. Owners can also edit the Owner role.
- You can give a role only permissions you hold yourself. A permission you do
  not hold is shown but cannot be switched on; one the role already has can
  stay, or be switched off.
- Only an Owner can reset the roles to the system defaults.
- The Owner role keeps its name, in a project and in the system defaults, and no
  other role can be called "Owner": it is the name that says who owns the
  project.

"Reset to defaults" gives every role its default name, permissions, colour and
place back. Members keep the role they are in, whatever order the roles were in.
Custom roles that are not among the system defaults are deleted, except those
that have members: they are kept, below the default roles.

The same holds for the extra permissions a single member can be given on top of
their role (through the API): only to a member who ranks below you, and only
permissions you hold. System admins are not bound by these rules.

Members see each other's names and usernames. Email addresses are visible to
system admins only.

## Project Settings

Access project settings by clicking the gear icon in the project header:

### General Settings
- **Name**: Display name of the project
- **Key**: Cannot be changed after creation
- **Description**: Project description shown in the sidebar
- **Color**: Theme color for the project

### Sprint Settings
- **Default Duration**: Default length for new sprints (1-4 weeks)
- **Auto Carryover**: Automatically move incomplete tickets to the next sprint
- **Done Columns**: Select which columns indicate completed work

### Hooks (GitHub Webhooks)

A project with a repository URL can update its tickets from commit messages
(`fixes PUNT-12`). GitHub sends pushes to `/api/webhooks/github`, and PUNT
only acts on a push it can attribute to your repository:

- **Webhook Secret**: Generate one and enter the same secret in the
  repository's webhook settings on GitHub. Pushes must then be signed with it.
- **Accept unsigned webhooks**: Off by default. Without a secret, PUNT rejects
  every webhook request for the project, and the tab says so. Switch this on
  only if the sender cannot sign its requests: anyone who knows the project's
  repository URL can then send commit messages that move or close its tickets.
  The switch has no effect while a secret is set.

### Attachments and Images

Files attached to tickets and images in descriptions can be opened by the
members of the project (and system admins) while signed in. Their links do not
work for anyone else, so a copied image link cannot be used to share a file
with people outside the project.

## Switching Projects

Use the sidebar to navigate between your projects:
- Click a project name to open it
- Use keyboard shortcuts for quick navigation
- Recently accessed projects appear at the top

## Deleting a Project

:::danger
Project deletion is permanent and removes all associated data including tickets, sprints, and history.
:::

Only project owners can delete a project:
1. Open Project Settings
2. Scroll to the Danger Zone
3. Click "Delete Project"
4. Confirm by typing the project name
