# Appointment chat

Text chat between the patient and the doctor of one appointment. Transport: socket.io namespace `/chat` plus REST. Mobile should use the socket for live traffic and REST for history, unread counts and retry-safe sends.

## Authorisation
- Only the appointment's own patient and its doctor (`appointment.patient.userId` / `appointment.doctor.userId`). Everyone else gets `403` (REST) or `{status:"error", code:"FORBIDDEN"}` (socket). A patient can never read, mark or send in another patient's chat.
- The sender is always the authenticated user (socket JWT or bearer token). `senderId` / `receiverId` in a payload are ignored; the receiver is derived from the appointment.
- Socket auth: `io(url + "/chat", { auth: { token: <access token> } })`. The principal is re-checked on every event; a deactivated or revoked user is disconnected.

## Closing rules
Chat is closed (history, send, join all refused with 403) when the appointment is `CANCELLED` or `NO_SHOW`, or `COMPLETED` more than 30 days ago.

## Limits
- Message: trimmed, 1–2000 characters. Empty/whitespace-only -> `MESSAGE_EMPTY`; longer -> `MESSAGE_TOO_LONG`; non-text -> `MESSAGE_INVALID`.
- Socket: 20 `send_message` per 10 s per socket -> `RATE_LIMITED`.
- REST send: 20 per 10 s per client (HTTP `429`).
- `clientMessageId` / `Idempotency-Key`: 1–100 chars of `A-Za-z0-9._:-`, else `CLIENT_MESSAGE_ID_INVALID`.

## Socket events (namespace `/chat`)
| Direction | Event | Payload | Ack / notes |
|---|---|---|---|
| client -> server | `join_room` | `{ appointmentId }` | `{status:"success"}` or error ack. Join before expecting live events. |
| client -> server | `send_message` | `{ appointmentId, content, clientMessageId? }` | `{status:"success", data: Message}` or error ack |
| server -> room | `receive_message` | `Message` | sent to sender and recipient sockets in the room |
| server -> room | `messages-read` | `{ appointmentId, readerId, readAt, count }` | emitted when `readerId` fetched history and `count` messages were newly marked read |
| server -> sender socket | `chat_error` | `{ status:"error", code, message }` | same body as the error ack |

Error ack: `{ status: "error", code, message }`. Codes: `MESSAGE_EMPTY`, `MESSAGE_TOO_LONG`, `MESSAGE_INVALID`, `CLIENT_MESSAGE_ID_INVALID`, `CLIENT_MESSAGE_ID_REUSED`, `RATE_LIMITED`, `FORBIDDEN`, `NOT_FOUND`, `APPOINTMENT_ID_INVALID`, `ERROR`.

`Message`:
```json
{ "id": "uuid", "appointmentId": "…", "content": "text", "senderId": "userId", "receiverId": "userId",
  "createdAt": "ISO", "isRead": false, "readAt": null, "clientMessageId": "k1 | null" }
```

## Matching a pending bubble
The `Message` in the `send_message` ack and in `receive_message` always includes the sender's `clientMessageId` (null only if none was sent). Sending the same `clientMessageId` twice stores one message; the second ack returns the original `Message` (same `id`) and nothing is re-emitted or re-notified.

## REST (bearer token, roles PATIENT or DOCTOR)
- `GET /chat/:appointmentId/history` -> `Message[]` oldest first. Side effect: marks the other party's unread messages to you as read (idempotent) and emits `messages-read` to the room when something changed. Your own messages keep `isRead:false` until the other side opens history.
- `GET /chat/threads?limit=&cursor=` -> `{ items: Thread[], nextCursor: string|null }`. Your own appointments only (as patient or doctor). Limit default 50, max 100; pass `nextCursor` back as `cursor`. Ordered by appointment date, newest first. Lists every appointment whose chat is open, plus closed ones that already have messages. **Read-only: marks nothing read.** Three queries per page whatever the size (appointments, unread groupBy, last message via `DISTINCT ON`).
  ```json
  { "items": [ { "appointmentId": "uuid", "otherPartyName": "Dan Doctor",
      "lastMessage": { "preview": "max 80 chars", "createdAt": "ISO", "mine": false },
      "unreadCount": 3, "closed": false, "closedReason": null } ],
    "nextCursor": null }
  ```
  `lastMessage` is `null` when nothing was sent yet. `otherPartyName` is the doctor for patients and the patient for doctors. `closedReason` is `CANCELLED`, `NO_SHOW`, `COMPLETED_OVER_30_DAYS` or `null` (a closed thread cannot be opened or sent to).
- `GET /chat/unread-count` -> `{ total, items: [{ appointmentId, unread }] }`, only your incoming unread messages, only appointments whose chat is not cancelled/no-show.
- `POST /chat/:appointmentId/messages` body `{ content, clientMessageId? }`, optional header `Idempotency-Key` (wins over the body field). `201` with the stored `Message`; it is also emitted to the room as `receive_message`. Retrying with the same key returns the same stored message (no duplicate, no second emit, no second notification). Reusing a key on a different appointment -> `409 CLIENT_MESSAGE_ID_REUSED`. Keys are scoped per sender. The socket `send_message` accepts the same `clientMessageId`, so a message sent over a dying socket can be retried over REST with the same id.

## Unread semantics
Unread = messages addressed to you with `isRead:false`. Only `GET /chat/:appointmentId/history` marks read (opening the chat screen); joining a room or receiving a live message does not. A client showing the thread live should call history (or hit it once on open) so the sender sees the receipt, and may refetch `unread-count` after.

## Notifications
When a message is sent and the recipient has no socket in the room, one notification of type `NEW_CHAT_MESSAGE` (title "New message", message "New message about your appointment", no message text) is created for the recipient, at most one per appointment per 5 minutes. `NEW_CHAT_MESSAGE` already existed in the `NotificationType` enum (no enum change). Clients should deep-link it to the chat list/unread badge when recognised and otherwise treat unknown types generically (see `docs/RX-ORDERING.md` section 3a). The notification row carries `appointmentId` (nullable column, ids only, never message text) so the client can deep-link straight to `/chat/:appointmentId`; the title/message text stays id-free. Other notification types leave it `null`.

## Data
Migration `20261223100000_chat_read_receipts_idempotency` (additive): `chat_messages.readAt`, `.clientMessageId` (unique per `senderId`), `.notifiedAt` (notification throttle marker), index on `(receiverId, isRead)`.

Migration `20261223130000_notification_appointment_id` (additive): nullable `notifications.appointmentId` (no FK) and index `chat_messages(appointmentId, createdAt DESC)` for the thread list (EXPLAIN-checked: index scan).
