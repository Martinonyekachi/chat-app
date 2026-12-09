# Muse private chat

The Express API uses PostgreSQL for accounts, conversations, messages,
notification preferences, and revocable JWT sessions. Login sets an HTTP-only
session cookie; JWTs are never returned to frontend JavaScript. Socket.IO
connections obtain a short-lived, session-bound ticket through the authenticated
API and refresh it when reconnecting.

## Local setup

1. Create a PostgreSQL database named `muse`.
2. Copy `.env.example` to `.env`. Set `DATABASE_URL` to that database,
   `JWT_SECRET` to a random value of at least 32 characters (for example,
   `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`).
   Set `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, and
   `CLOUDINARY_API_SECRET` from your Cloudinary dashboard. Keep `.env` private
   and out of source control.
3. From this directory, run `npm install` and `npm run dev` (or `npm start`).
   The API creates or migrates the users, sessions, conversations, messages,
   group, and receipt tables at startup and listens on port 3001. Profile
   display names, bios, and avatar storage keys are stored with each user.
   `npm run dev` restarts the API when backend files change.
4. In a separate terminal, switch to `../frontend` and run `npm install` and
   `npm run dev`. Open `http://localhost:5173` for the chat UI. To test from a
   phone on the same Wi-Fi, open `http://<computer-LAN-IP>:5173`. Do not start
   the frontend Vite server from this `Backend` directory.
5. Register at least three accounts in separate browser sessions. Use **Start
   a conversation** for direct chats or **Create a group** to choose multiple
   members and start a group conversation.

The Vite development server proxies API and Socket.IO traffic to
`http://localhost:3001`. In production, serve both through the same origin or
configure `WEB_ORIGIN` as a comma-separated allowlist of frontend origins.
Never put database credentials or JWT secrets in frontend environment files.
When using separate Render services, open the **Static Site** URL for the chat
UI; the backend Web Service is an API and does not serve the frontend at `/`.

Profile pictures are limited to 5 MB and JPEG, PNG, or WebP. New profile
pictures are uploaded from memory to the authenticated Cloudinary folder
`chat-app/avatars`; PostgreSQL stores the Cloudinary identifiers, secure URL,
version, sanitized original filename, MIME type, byte size, and upload time
with the owning user. Chat attachments store the same media metadata on their
existing message attachment records.
The existing authenticated profile-picture endpoint continues to serve both
legacy local files and Cloudinary-backed pictures.
To safely check Cloudinary credentials from this directory without displaying
them, run:

```sh
node --input-type=module -e "import('./config/cloudinary.js').then(async ({ verifyCloudinaryConnection }) => console.log(await verifyCloudinaryConnection()))"
```

Group pictures use the same validated image types and size limit and are stored
in `Backend/uploads/groups`. Group membership, roles, message history, and
per-recipient delivery/read timestamps are stored in PostgreSQL. Group history
is visible only from the member's latest join time. Admins can update group
details and manage members; when an admin leaves, the longest-standing active
member becomes admin. Configure durable image storage before relying on group
pictures in production.

New message attachments support JPEG, PNG, and WebP images (up to 5 MB), MP4
and WebM videos (up to 50 MB), and PDF, DOCX, XLSX, and PPTX documents (up to
10 MB). The API validates extensions, declared MIME types, and file contents;
Office Open XML files must contain their expected package entries. New
attachments are uploaded from memory to authenticated Cloudinary storage using
the image, video, or raw resource type. The existing authenticated attachment
endpoint continues to verify conversation or group membership before serving
them, and supports byte-range requests for video playback.

The conversation Media gallery lists existing attachment records through
authenticated, paginated `GET /api/conversations/:conversationId/media` and
`GET /api/groups/:groupId/media` endpoints (`category=photos|videos|documents`,
with optional `limit` and `before` cursor). It does not create or upload
additional media records. Gallery listing respects group membership, group
join history, and per-user message visibility; opening each image, video, or
document uses the same protected attachment endpoint.

Authenticated `DELETE /api/attachments/:attachmentId` removes the sender's
media message for everyone, subject to the same 15-minute limit as message
deletion. PostgreSQL tombstones the message, preserves receipt rows, and
atomically queues the Cloudinary asset for cleanup. A retry worker checks for
remaining references and retries Cloudinary failures; profile-picture
replacement and removal use the same cleanup queue.

Previously uploaded documents remain in `Backend/uploads/attachments` and are
not automatically migrated. Group pictures remain in
`Backend/uploads/groups`; both directories are ignored by Git. Render's
ordinary service filesystem is not durable, so configure persistent storage
for these legacy local assets or migrate them separately. Uploads use memory
storage with per-file MIME limits and a maximum of two concurrent media
uploads per backend instance. Two valid 50 MB videos can still require
substantial memory; use streaming storage before increasing upload concurrency.

## Render deployment

- On the backend Web Service, set `DATABASE_URL` to the Render PostgreSQL
  connection URL and `JWT_SECRET` to a unique random value of at least 32
  characters. Set `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, and
  `CLOUDINARY_API_SECRET` as backend-only secrets. Set `NODE_ENV=production`
  and `WEB_ORIGIN` to the exact frontend origin (for example,
  `https://your-muse.onrender.com`, without a trailing slash). Add any custom
  frontend domains as comma-separated origins.
- Production database connections force `sslmode=verify-full`. This keeps TLS
  enabled, validates the database certificate and hostname, and avoids the
  weaker `uselibpqcompat` behavior. Use a Render database URL whose TLS
  certificate can be verified; do not switch to `sslmode=require` with
  compatibility mode or disable certificate checks.
- Render supplies `PORT` to the backend automatically. The server trusts one
  proxy hop for client IP resolution and rate limiting.
- On the frontend Static Site, set the build-time variable
  `VITE_API_BASE_URL` to the backend URL ending in `/api` (for example,
  `https://your-api.onrender.com/api`). The current
  `frontend/.env.production` value is used when building locally; configure
  the value in Render as well so a Render build targets the deployed backend.
- Configure the Static Site build command as `npm run build` with
  `frontend` as its root directory and `dist` as its publish directory. Keep
  `DATABASE_URL` and `JWT_SECRET` exclusively on the backend.

Passwords are hashed with bcrypt. API requests and Socket.IO connections
validate the same signed JWT from the HTTP-only cookie against the active
session table. Unsafe HTTP requests require an allowed `Origin`, and Socket.IO
handshakes require an allowed origin. Logging out revokes the session and
disconnects its sockets. Conversation membership is checked before history
access, socket room joins, and message persistence.
Messages are broadcast only after the PostgreSQL transaction commits.
Socket.IO typing events are authorized against the authenticated socket user
and conversation membership, then sent only to that conversation's other
participant.

Direct and group message-history endpoints return the newest 50 messages by
default (up to 100 per request). Use the opaque `nextCursor` as the `before`
query parameter to fetch older messages; each response includes `hasMore`.
History is ordered by `(created_at, id)` so messages sharing a timestamp are
handled consistently. An `around` message ID loads a page ending at that
visible message for search-result navigation. Group history still excludes
messages created before the member's latest join and messages hidden by the
requesting user.

`GET /api/messages/search?q=...` searches text messages across conversations
the authenticated user can access. Optional `conversationId` or `groupId`
parameters scope the search to one conversation. PostgreSQL
`websearch_to_tsquery('simple', ...)` uses partial GIN indexes on active text
messages; globally deleted messages and messages hidden by the user are
excluded. Results are capped at 50 and include sender and conversation
identifiers for navigation.

Message creation time represents sent status. Nullable `delivered_at` and
`read_at` timestamps record recipient receipts; authenticated Socket.IO receipt
events update these fields and notify the sender's user room.
Message reactions are stored in `message_reactions` with one reaction per user
and message. Text edits retain prior text in `message_edits`; owners can edit
within 15 minutes. Owners can hide their messages from themselves at any time
or delete them for everyone within 15 minutes. Global deletion leaves a
tombstone and receipt timestamps, while removing attachment metadata and the
private file. All mutation events revalidate conversation membership and
message ownership using the authenticated socket identity.
Authenticated profile endpoints only return public profile fields and allow
profile edits only for the authenticated account. Profile changes are sent to
that user's active conversation partners without including email or
authentication data.
Group message history, socket room joins, typing indicators, messages, and
receipts are validated against active membership. Group events use separate
`group:*` Socket.IO names and `group:<id>` rooms; direct-chat events and tables
remain unchanged. Group senders see per-recipient delivery/read counts.

Notification preferences (`enabled` and `showPreview`) and per-conversation
mutes are stored in PostgreSQL. `GET /api/notifications/summary` returns
unread counts and saved settings. Update global settings with
`PATCH /api/notifications/preferences`; mute or unmute direct and group
conversations using the corresponding `PUT` or `DELETE` notification-mute
routes. Socket.IO emits unread, preference, and mute changes to the
authenticated user's sessions. Unread totals are derived from existing
message/read-receipt data rather than maintained as a second counter. Browser
notifications are client-side and only run while the user is signed in.

Sessions are cookie-only. In production, the frontend and API must use HTTPS,
and `WEB_ORIGIN` must list every exact frontend origin so credentialed API and
Socket.IO requests are accepted. Local development defaults allow
`localhost:5173` and `127.0.0.1:5173`.
