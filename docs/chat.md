# Job chat

Chat rooms are created automatically when a technician accepts a job offer.
Each assignment gets a separate room, so a later technician cannot access a
previous assignment's conversation. Existing active assignments receive a room
when the chat migration is applied.

All REST routes use `{{baseUrl}}/api/v1`. Member routes accept a customer or
technician bearer token, but the account must be a participant in that room.
Admin routes require an admin session cookie or administrator bearer token.

## Member room and message endpoints

| Method | URL | Purpose |
| --- | --- | --- |
| GET | `/chat/rooms` | List the signed-in member's unarchived rooms, including unread counts and the first unread message ID |
| GET | `/chat/rooms/{{chatRoomId}}` | Read room/job details |
| GET | `/chat/rooms/{{chatRoomId}}/messages?limit=50` | List messages; page older messages with `beforeMessageId` or load forward from a message with `afterMessageId` |
| POST | `/chat/rooms/{{chatRoomId}}/messages` | Send a text message |
| POST | `/chat/rooms/{{chatRoomId}}/messages/media` | Send a voice note, image, document, or short video |
| GET | `/chat/rooms/{{chatRoomId}}/messages/{{chatMessageId}}/media` | Download a message attachment |
| POST | `/chat/rooms/{{chatRoomId}}/messages/location` | Send a location |
| POST | `/chat/rooms/{{chatRoomId}}/messages/contact` | Send a contact |
| POST | `/chat/rooms/{{chatRoomId}}/delivered` | Mark messages through a message ID as delivered to this member's device |
| POST | `/chat/rooms/{{chatRoomId}}/read` | Mark messages through a message ID as read |
| PATCH | `/chat/rooms/{{chatRoomId}}/messages/{{chatMessageId}}` | Edit the sender's text message within 15 minutes of sending |
| DELETE | `/chat/rooms/{{chatRoomId}}/messages/{{chatMessageId}}` | Delete/tombstone the sender's unread message for everyone |
| POST | `/chat/rooms/{{chatRoomId}}/messages/{{chatMessageId}}/hide` | Delete a message for this member only |
| PUT | `/chat/rooms/{{chatRoomId}}/messages/{{chatMessageId}}/reaction` | React with one emoji: `{"emoji":"👍"}`; replaces an earlier reaction |
| DELETE | `/chat/rooms/{{chatRoomId}}/messages/{{chatMessageId}}/reaction` | Remove this member's reaction |
| DELETE | `/chat/rooms/{{chatRoomId}}` | Archive this room for the member after the job is terminal |

### Send text

**POST** `{{baseUrl}}/api/v1/chat/rooms/{{chatRoomId}}/messages`

```json
{
  "text": "I can come by at 10:00 tomorrow."
}
```

Add `replyToMessageId` to a text, attachment, location, or contact to reply to a
message in the same room. Text is limited to 4,000 characters. Members cannot send when their room is
disabled, their membership is blocked, or the job is no longer active.

### Send an attachment

**POST** `{{baseUrl}}/api/v1/chat/rooms/{{chatRoomId}}/messages/media`

In Postman, choose **Body → form-data** and add:

| Key | Type | Example |
| --- | --- | --- |
| `type` | Text | `IMAGE` |
| `file` | File | Select a local file |
| `durationSeconds` | Text (optional) | `90` for a voice note |

Allowed types and limits:

- Images: 10 MiB.
- PDF, DOC, or DOCX files: 20 MiB.
- Voice notes: 20 MiB and at most 5 minutes. Supply `durationSeconds` for
  voice notes.
- Videos: 50 MiB and at most 60 seconds. Duration is checked from
  the media container.

The server detects the content from the file itself, not from its name or
declared MIME type, and converts what phones cannot all play: voice notes to M4A
(AMR, 3GP, OGG, WebM, CAF, FLAC, AIFF, WMA and others), videos to MP4, and
uncommon images to JPEG. HEIC photos are converted by the app before upload.
Conversion uses the `ffmpeg-static` package. Voice notes also get a `waveform`
of loudness values for drawing. Attachment content is stored in private object storage; use the authenticated download
endpoint rather than exposing storage URLs.

### Send a location or a contact

**POST** `{{baseUrl}}/api/v1/chat/rooms/{{chatRoomId}}/messages/location`

```json
{ "latitude": -1.9441, "longitude": 30.0619, "name": "Home", "address": "KG 7 Ave" }
```

**POST** `{{baseUrl}}/api/v1/chat/rooms/{{chatRoomId}}/messages/contact`

```json
{ "name": "Jean", "phoneNumbers": ["+250788111222"] }
```

The message's `payload` holds the location or contact.

### Mark messages read

**POST** `{{baseUrl}}/api/v1/chat/rooms/{{chatRoomId}}/read`

```json
{
  "messageId": "{{chatMessageId}}"
}
```

This records a read receipt for messages up to the selected message. An
administrator inspecting a conversation does not create member read receipts.
The mobile app starts at the first unread message and marks the room's existing
unread messages through the latest message as read when opened. Messages that
arrive while the room is open are marked read as they become visible.

### Edit or delete a message

Edit a text message, read or not, within 15 minutes of sending it with **PATCH**
`{{baseUrl}}/api/v1/chat/rooms/{{chatRoomId}}/messages/{{chatMessageId}}`:

```json
{
  "text": "Updated: I can come by at 11:00 tomorrow."
}
```

Use **DELETE**
`{{baseUrl}}/api/v1/chat/rooms/{{chatRoomId}}/messages/{{chatMessageId}}` to
remove an unread message for everyone, which leaves a tombstone in the
conversation. Once the other member has read it, a member can only delete it for
themselves with `/hide`.

## Job actions from the room

These endpoints reuse the existing job lifecycle and payment rules:

| Method | URL | Body |
| --- | --- | --- |
| POST | `/chat/rooms/{{chatRoomId}}/cooperation/confirm` | None |
| POST | `/chat/rooms/{{chatRoomId}}/cooperation/deny` | `{"reason":"We could not agree on the terms."}` |
| POST | `/chat/rooms/{{chatRoomId}}/cancel` | `{"reason":"The customer no longer needs the repair."}` |
| PATCH | `/chat/rooms/{{chatRoomId}}/status` | `{"status":"ON_HOLD","reason":"Waiting for a replacement part."}` |
| POST | `/chat/rooms/{{chatRoomId}}/pause` | None |
| POST | `/chat/rooms/{{chatRoomId}}/resume` | None |

Room responses include the job's shared `workStatus`, optional
`workStatusReason`, and `completionConfirmationDueAt`. The technician moves
the work status without leaving the room: `HEADING_TO_LOCATION`, `ARRIVED`,
`IN_PROGRESS`, `ON_HOLD` (a reason is required), and `COMPLETED`. Marking it
`COMPLETED` starts a 10-minute confirmation window for the customer, who can
only send `{"status":"COMPLETED"}` on the same endpoint to confirm. Without
confirmation and without an unresolved dispute, the job is completed
automatically at the deadline, and `chat:job:updated` (`{ "id": jobId }`) is
pushed to the job's rooms so an open chat reloads.

Both job participants must confirm cooperation before the job/payment follows
the agreed confirmed flow. A pre-confirmation denial releases the assignment;
normal jobs return for reassignment and SOS jobs resume dispatch. The room is
disabled when the assignment ends. Once both participants confirm job
completion, the room is completed and members can no longer send messages.

## Administrator moderation

Admin requests use the `/api/v1/admin/chat/rooms` prefix:

| Method | URL | Purpose |
| --- | --- | --- |
| GET | `/admin/chat/rooms` | List rooms |
| GET | `/admin/chat/rooms/{{chatRoomId}}` | Inspect room details |
| GET | `/admin/chat/rooms/{{chatRoomId}}/messages?limit=50` | Inspect messages without marking them read |
| POST | `/admin/chat/rooms/{{chatRoomId}}/messages` | Send an administrative text message |
| POST | `/admin/chat/rooms/{{chatRoomId}}/messages/media` | Send an attachment |
| GET | `/admin/chat/rooms/{{chatRoomId}}/messages/{{chatMessageId}}/media` | Download an attachment |
| PATCH | `/admin/chat/rooms/{{chatRoomId}}/status` | Disable or enable a room |
| PATCH | `/admin/chat/rooms/{{chatRoomId}}/members/{{userId}}` | Block/unblock a member |
| PATCH | `/admin/chat/rooms/{{chatRoomId}}/messages/{{chatMessageId}}/block` | Block/unblock a message |
| DELETE | `/admin/chat/rooms/{{chatRoomId}}/messages/{{chatMessageId}}` | Permanently delete a message |

Example administrative room disable request:

```json
{
  "disabled": true,
  "reason": "Under review"
}
```

Member block/unblock and message block/unblock use `{"blocked":true,"reason":"..."}`.
Admins may send to disabled rooms. A completed room cannot be re-enabled.
Administrative message deletion and moderation are audited.

## Phone alerts

Every message sent by a member or an administrator is also pushed to the
phones of the other room members, except blocked or archived ones. The push
carries `type: CONVERSATION_MESSAGE`, `jobId`, `roomId` and `messageId`, and
adds nothing to `/notifications`. Shared contacts and places are named without
their details, because an alert can show on a locked screen. Automatic work
status notes are not pushed here; the job already sends its own notification.

## Realtime Socket.IO

Connect to the Socket.IO namespace `{{baseUrl}}/chat` with the same access
token:

```javascript
const socket = io(`${baseUrl}/chat`, {
  auth: { accessToken }
});
```

Client events:

| Event | Payload |
| --- | --- |
| `chat:join` | `{"roomId":"{{chatRoomId}}"}` |
| `chat:leave` | `{"roomId":"{{chatRoomId}}"}` |
| `chat:message:send` | `{"roomId":"{{chatRoomId}}","text":"Hello"}` |
| `chat:message:read` | `{"roomId":"{{chatRoomId}}","messageId":"{{chatMessageId}}"}` |
| `chat:typing` | `{"roomId":"{{chatRoomId}}","active":true}` |

The server emits `chat:message:new`, `chat:message:updated`,
`chat:message:delivered`, `chat:conversation:updated` and
`chat:conversation:read` (price offers sent and seen),
`chat:message:deleted`, `chat:message:read`, `chat:message:moderated`,
`chat:member:moderated`, `chat:room:updated`, `chat:job:updated`, and
`chat:typing` to room members. A blocked or archived member's connected
sockets are removed from the room. Upload attachments over REST; only message
metadata is broadcast over Socket.IO. Redis is used by the Socket.IO adapter to
distribute events across API instances.

## Live technician list

While a client chooses a technician, the app follows that service on the
`/events` namespace instead of `/chat`. It sends `technicians:watch` with
`{"serviceCategoryId":"<uuid>"}` and `technicians:unwatch` when it leaves, and
sends the first again after every reconnect. The server answers each change of
a technician's availability with `technicians:availability`
(`{"technicianId":"<uuid>","available":true}`), including when they reach or
drop below the limit of three active jobs. No sign-in is needed, because the
same availability is already public. The event does not say whether the
technician is near enough, so reload `GET /jobs/matching-technicians` after it.
