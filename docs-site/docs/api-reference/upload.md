---
sidebar_position: 7
---

# File Upload API

Endpoints for uploading files and managing attachments.

## Upload Configuration

### Get Upload Config

Retrieve current upload limits and allowed file types.

```http
GET /api/upload
```

#### Response

Sizes are in bytes. These are the defaults; an admin changes them under
**Admin > System Settings > File Uploads**.

```json
{
  "allowedTypes": [
    "image/jpeg", "image/png", "image/gif", "image/webp",
    "video/mp4", "video/webm", "video/ogg", "video/quicktime",
    "application/pdf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "text/plain", "text/csv"
  ],
  "maxSizes": {
    "image": 10485760,
    "video": 104857600,
    "document": 26214400
  },
  "maxAttachmentsPerTicket": 20
}
```

## Upload File

Upload a file to the server.

```http
POST /api/upload
Content-Type: multipart/form-data
```

### Request

| Field | Type | Description |
|-------|------|-------------|
| `files` | File | The file to upload. Repeat the field for several files. |
| `projectId` | string | Key or id of the project the files are for. You must be a member (`403` otherwise, `404` for an unknown project). Its members can open the files. Without it, only you can. |

### Response

```json
{
  "success": true,
  "files": [
    {
      "id": "screenshot-1705312800000-abc123",
      "filename": "screenshot-1705312800000-abc123.png",
      "originalName": "screenshot.png",
      "mimetype": "image/png",
      "size": 102400,
      "url": "/uploads/screenshot-1705312800000-abc123.png",
      "category": "image"
    }
  ]
}
```

## Download File

```http
GET /uploads/{filename}
```

Uploaded files are not public. The request needs a session cookie or an
`X-MCP-API-Key` header of a user who may see the file:

| File | Who can open it |
|------|-----------------|
| Uploaded with a `projectId` | Members of that project, and system admins |
| Uploaded without one | The uploader, and system admins |
| `/uploads/avatars/*`, `/uploads/branding/*` | Anyone, without signing in |

A file belongs to the one project it was uploaded for. Referring to it from a
ticket of another project does not open it to that project's members. Moving a
ticket to another project moves its attachments and embedded images with it.

| Status | Meaning |
|--------|---------|
| `200` / `206` | The file, or the requested byte range (`Range` is supported) |
| `304` | Not modified (`If-None-Match` matched the `ETag`) |
| `401` | No session and no API key. Never a redirect to the login page. |
| `404` | No such file, or one you may not see (the two are not told apart) |

Response headers:

| Header | Value |
|--------|-------|
| `Cache-Control` | `private, no-cache` (avatars and logo: `private, max-age=31536000, immutable`) |
| `ETag` | Changes when the file does |
| `Content-Disposition` | `inline` for images, video and PDF; `attachment` for everything else |
| `X-Content-Type-Options` | `nosniff` |

The image optimizer (`/_next/image`) does not serve `/uploads/` URLs.

### Validation

Files are validated against:

1. **MIME Type**: Must be in the allowed types list
2. **File Size**: Must not exceed category limit
3. **Extension**: Must match MIME type

## Allowed File Types

The sizes are the defaults.

### Images

| Type | Extension | Max Size |
|------|-----------|----------|
| JPEG | `.jpg`, `.jpeg` | 10 MB |
| PNG | `.png` | 10 MB |
| GIF | `.gif` | 10 MB |
| WebP | `.webp` | 10 MB |

### Videos

| Type | Extension | Max Size |
|------|-----------|----------|
| MP4 | `.mp4` | 100 MB |
| WebM | `.webm` | 100 MB |
| OGG | `.ogg` | 100 MB |
| QuickTime | `.mov` | 100 MB |

### Documents

| Type | Extension | Max Size |
|------|-----------|----------|
| PDF | `.pdf` | 25 MB |
| Word | `.doc`, `.docx` | 25 MB |
| Excel | `.xls`, `.xlsx` | 25 MB |
| Text | `.txt` | 25 MB |
| CSV | `.csv` | 25 MB |

## Blocked File Types

The following types are blocked for security:

| Type | Reason |
|------|--------|
| SVG | XSS risk via embedded scripts |
| HTML | XSS risk |
| JavaScript | Code execution |
| Executable | Malware risk |

## Avatar Upload

Avatars have special handling. See [Authentication API](/api-reference/authentication#upload-avatar).

### Avatar Processing

Uploaded avatars are automatically:
- Resized to 256x256 pixels
- Converted to WebP format
- Stripped of metadata (EXIF, etc.)

## File Storage

### Storage Location

Files are stored in `public/uploads/` inside the PUNT install directory and served at `/uploads/...` (see [Download File](#download-file) for who can open them):

```
public/uploads/
├── avatars/       # User profile pictures
├── branding/      # Custom logo
└── *.png, *.pdf…  # Ticket attachments and inline images
```

### Filename Generation

Uploaded files are renamed to prevent collisions:

```
{name}-{timestamp}-{random}.{extension}
```

Example: `screenshot-1705312800000-a1b2c3.png`

Original filenames are preserved in the database.

### Unused Files

Removing an attachment or deleting a ticket does not delete the file at once, because both can be undone. PUNT deletes a file once nothing has referred to it for 7 days: no attachment in any project, and no text that contains its address. Ticket history counts as such a text: an image that was taken out of a description is kept as long as the activity entry that shows the old description.

- **During those 7 days the file can still be opened** by the members of its project, as before.
- A file that was uploaded and never attached or embedded is deleted in the same way.
- Attaching or embedding the file again, or undoing the removal, starts the 7 days anew.
- Avatars, the logo, and files PUNT has no record of are never deleted this way.

There is nothing to schedule: PUNT looks for unused files while it is being used, at most once an hour. Each deleted file is named in the server log (`[Uploads] Deleted ...`).

## Error Responses

### 400 Bad Request - Invalid Type

```json
{
  "error": "File type not allowed",
  "allowed": ["image/jpeg", "image/png", "image/gif", "image/webp"]
}
```

### 400 Bad Request - File Too Large

```json
{
  "error": "File too large",
  "maxSize": 5242880,
  "actualSize": 10485760
}
```

### 400 Bad Request - No File

```json
{
  "error": "No file provided"
}
```

### 413 Payload Too Large

```json
{
  "error": "Request body too large"
}
```

## Client-Side Validation

For better UX, validate files before upload:

```typescript
async function validateFile(file: File) {
  const config = await fetch('/api/upload').then(r => r.json())

  // Check type
  const category = getFileCategory(file.type)
  if (!category) {
    throw new Error('File type not allowed')
  }

  // Check size
  const maxSize = config[`max${category}Size`]
  if (file.size > maxSize) {
    throw new Error(`File too large (max ${formatBytes(maxSize)})`)
  }

  return true
}
```

## Security Considerations

### Content-Type Validation

The server validates both:
- The `Content-Type` header
- The actual file content (magic bytes)

This prevents type spoofing attacks.

### Path Traversal Prevention

Filenames are sanitized to prevent directory traversal:
- Only alphanumeric characters allowed
- No path separators
- Server-generated unique names

### XSS Prevention

SVG files are blocked because they can contain embedded JavaScript:

```xml
<!-- Malicious SVG example - blocked -->
<svg onload="alert('xss')">
</svg>
```

Use PNG or WebP for web graphics instead.
