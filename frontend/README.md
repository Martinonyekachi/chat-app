# Muse frontend

During local development, the browser always sends API requests to `/api` and
Vite proxies `/api` and `/socket.io` to the backend configured by
`API_PROXY_TARGET` in `.env`. The Socket.IO proxy supplies the allowlisted
localhost origin when same-origin polling omits the `Origin` header; the API
continues to reject untrusted origins. Production builds use
`VITE_API_BASE_URL` to connect directly to the backend. Frontend environment
files contain routing settings only; database credentials and JWT secrets
belong in `../Backend/.env` and must never be added to frontend variables.

On successful login or registration, the API sets a signed JWT in an
HTTP-only session cookie and returns only public account data. The cookie uses
`SameSite=Lax` locally and `SameSite=None; Secure` in production. The frontend
sends it with API and Socket.IO requests; authentication tokens are not stored
in browser JavaScript storage. A legacy token saved by older versions is
removed when the app loads. Signing out revokes the active session and clears
the cookie.

For a deployed frontend, set `VITE_API_BASE_URL` to the backend API URL,
including `/api` (for example, `https://your-backend.example/api`). Set
`WEB_ORIGIN` to the frontend's exact origin so credentialed API and Socket.IO
requests are allowed. Production cookies require HTTPS; unsafe API requests
also require an allowlisted `Origin`.

The committed `.env.production` points this app's production build to
`https://chat-app-jyme.onrender.com/api`. Vite embeds this value at build time;
after changing it, redeploy the frontend. The frontend and backend must be
separate Render services:

- Frontend Static Site root: `frontend`; build command: `npm ci && npm run build`;
  publish directory: `dist`.
- Backend Web Service root: `Backend`; build command: `npm ci`; start command:
  `npm start`.

The backend service must allow the frontend's exact HTTPS origin in `WEB_ORIGIN`.
Socket.IO uses the API origin and the same HTTP server as the API; do not point
the socket client at the frontend Static Site hostname.
Open the frontend Static Site URL to use the app. The backend Web Service's
root `/` is not the chat UI; its health check is `/api/health`.

Typing indicators use `typing:start` and `typing:stop` Socket.IO events for the
active conversation. The sender stops typing after two seconds of inactivity,
when the draft is cleared, when a message is sent, or when the conversation or
socket changes.

Outgoing messages display Sent, Delivered, or Read status. Delivery receipts
are sent after live messages or fetched history reach the app; read receipts
are sent for incoming messages in the open conversation.

Profiles use each account's username plus its editable display name, bio, and
optional profile picture. Open your profile from the inbox heading or another
user's profile from the chat header. Avatar requests use the authenticated API;
profile changes are broadcast only to the user's own sessions and conversation
partners.

Groups can be created from the inbox, with an optional picture and multiple
members. Open a group's header to update its name or picture, add or remove
members as an admin, browse the member list, or leave. Group messages show the
sender's profile and per-recipient delivery/read counts. Group typing, messages,
and receipts use separate Socket.IO events from direct conversations.

Messages can include JPEG, PNG, or WebP images (up to 5 MB), MP4 or WebM videos
(up to 50 MB), and PDF, DOCX, XLSX, or PPTX documents (up to 10 MB). Images
preview in the conversation, videos use the authenticated attachment stream,
and document cards show the name, type, size, and a download action. Upload
progress is displayed while sending. Attachment messages use the existing
direct/group message and receipt flows.

Open the **Media** tab in a direct or group conversation to browse shared
photos, videos, and documents. Photos open in a larger viewer, videos preview
in the gallery, and documents can be downloaded. Older items are loaded in
pages; all gallery requests and file retrieval use authenticated endpoints and
respect conversation membership.
The sender can delete their own gallery media for everyone while the existing
15-minute message-deletion window is open. The gallery updates immediately and
other conversation members receive the existing real-time deletion event.

Messages support one emoji reaction per user, text editing for 15 minutes, and
owner-only deletion for the sender or all participants. Editing and reactions
update in real time; deletion-for-everyone keeps a tombstone and receipt status,
while deletion-for-me hides that message only from the current user's history.
Press and hold a message to open its reaction, edit, and delete actions. On
desktop, right-click the message; keyboard users can focus it and press Enter
or Space.

The inbox includes separate conversation-name and message search fields.
Message search can cover all accessible direct and group conversations or be
limited to the active conversation. Select a result to open its conversation
at the matching message. Conversation history initially loads the newest 50
messages; use **Load older messages** to fetch earlier pages while preserving
the current scroll position. Search navigation, pagination, and live messages
share the same ID-based message merge to avoid duplicates.

Notification settings are available from the inbox header. Unread totals and
per-conversation badges refresh from server-side message receipts. Notifications
are suppressed for the conversation currently in view and for muted chats.
Browser alerts require permission; previews are off by default. Preferences and
mutes are saved in PostgreSQL and apply again after reconnecting.

The theme control in the inbox header switches between light and dark themes.
The app remains usable on mobile, where the conversation list and active chat
take turns occupying the viewport.

## Run locally

1. Start the API by running `npm start` in `../Backend`.
2. Run `npm install` once, then `npm run dev` in this directory.
3. Open `http://localhost:5173` and register or log in with a database-backed
   account.
