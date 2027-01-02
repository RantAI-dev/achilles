# Spec: Chat and realtime messaging

Feature map: `docs/features/chat.md`

## Problem and user

Teams rely on direct messages, internal channels, external DMs, and external groups with attachments, voice notes, reactions, threads, pins, polls, buzzes, read cursors, and live WebSocket delivery. Because chat combines mutable membership, history-visibility cuts, archived/dissolved states, cross-org contacts, and WebSocket reconnection without a server replay log, edge problems cause leaked hidden history, duplicate messages, stuck unread badges, or dropped realtime events. This spec locks the positive, boundary, and negative rules for live chat and WebSocket sync.

## Scope

- Conversations (`/v1/conversations*`): `channel`, `dm`, `ext_dm`, external groups, roster roles (`owner`/`admin`/`member`), ownership transfer, leave, archive/unarchive, dissolve, and history visibility settings (`historyVisibleToNewMembers`).
- Messages & interactions: immutable message send (`POST .../messages` with `Idempotency-Key`), keyset pagination, single-message read, threads/replies, quote replies, attachments & voice notes, downloads, reactions (60-emoji set), pins, `@mentions`/`@all`/`@group`, buzzes & acknowledgements, interactive cards (`chat.poll`), and monotonic read cursors (`PUT .../read`).
- WebSocket lifecycle (`/v1/ws-ticket`, `/v1/ws`): ticket auth, Origin checks, presence watch, event fanout, queue overflow `resync`, and REST catch-up (`afterSeq`) on reconnect.

## Not in scope

- Message editing and single-message deletion (messages are immutable; `PATCH`/`DELETE .../messages/{id}` return `405 method_not_allowed`).
- Ringing 1:1 / group Calls from chat (covered in `docs/specs/calls.md`).
- Admin Chats recovery console (`restore`/`assign-owner` covered in `docs/specs/org-admin.md`).

## Decisions

- On send, read, add members, cards, buzzes, reactions, and pins, membership is checked before the body, so a non-member receives `404 not_found` even on a malformed payload. On role change, ownership transfer, leave, settings, archive, and dissolve, the body is validated first (`400 invalid_request` on a malformed body, the same answer whether or not the channel exists). An org owner or admin who is not a member can archive or dissolve a channel in their own org without joining it.
- Every message, card, and buzz send requires an `Idempotency-Key` (`1..=128` `[A-Za-z0-9._-]`, never `sys.*`); identical canonical retries return `201` with the original record even if the channel was later archived, while a retry after dissolve returns `404 not_found` and a different payload returns `409 conflict`.
- Archived channels block new content, member additions, and settings changes (`409 conversation_archived`) while still allowing read cursors, buzz acks, member governance, ownership transfer, leave, and unarchive.
- History visibility cuts (`hiddenThroughSeq`) apply by `thread_seq > hiddenThroughSeq` across message reads, thread replies, pins, attachment downloads (`404`), and quote previews (`isAvailable: false`); enabling history visibility resets all cuts to `0`.
- WebSocket auth never accepts `ticket` or `token` in the query string (`400`), enforces `ACHILLES_WS_ALLOWED_ORIGINS` (`403`), and closes with `4401` when no auth frame arrives within `5 s`. Text frames over `16 KiB` close with `1009`; pong frames do not count toward the `30 frames / 10 s` rate (the 31st non-pong frame or an 11th gateway socket closes with `4429`); no incoming frame for `60 s` closes with `4408`. The server uses `{"type":"resync"}` on `128`-frame queue overflow so clients catch up via REST `afterSeq`.

## Design

- Kind: `existing pattern`: the live `/chat` and `/chat/<conversationId>` views, sidebar filters, `ConversationHeader`, `RoomDock` (`Details`/`Pins`/`Thread`), `Composer`, and phone swipe/long-press sheets in `apps/web/src/modules/chat/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | Two users open the same channel in two browsers, send a text message with a ready file attachment, quote-reply, react, and reply in a thread → both browsers receive realtime WS frames, attachment downloads with `Cache-Control: no-store`, and unread divider clears after read | verify |
| E2 | positive | Browser disconnects from `/v1/ws` while another user sends 3 messages, then reconnects (or receives `resync` after >128 queued frames) → client refetches via `afterSeq={loadedSeq}` without duplicating already-loaded `seq` frames and restores exact order and unread state | verify |
| E3 | positive | Owner turns `historyVisibleToNewMembers` off at `seq = 50` and adds User B to an internal channel → User B gets `hiddenThroughSeq = 50`, `lastReadSeq = 50`, and `unreadCount = 0`; direct reads of hidden messages, their threads, and their attachments return `404`, including replies posted later under a hidden root, and quotes pointing before the cut show `isAvailable: false`; in an external group the added member's unread count is 1 (the members-added system message); turning visibility back on resets cuts to `0` | test |
| E24 | negative | User B from E3 lists pins in the channel → hidden messages are omitted from the pin list | test |
| E4 | positive | Two users simultaneously call `POST /v1/conversations` (`kind: "dm"`) for the same pair, or repeat `POST .../messages` with the same `Idempotency-Key` and canonical payload → DM returns one `201` and one `200` with the same conversation ID; message replay returns `201` with the original `seq` and no duplicate WS frame (even if the channel was later archived; after dissolve the retry returns `404`) | test |
| E5 | positive | User sends a Buzz (`POST .../buzzes`), creates a `chat.poll` card (`POST .../cards`), votes via `card-actions`, and pins a top-level message → recipients receive pending buzzes (`GET /v1/buzzes`) and can acknowledge (`PUT .../buzzes/ack`), votes update the card, and pins list in `GET .../pins` | test |
| E6 | boundary | Message body is trimmed `1..=4,000` Unicode chars (`\n` and `\t` allowed), or empty when 1..=10 ready attachments are present → succeeds (`201`); 4,001 chars, whitespace-only without attachments, control char `\u0007`, or 11 attachments return `400 invalid_request` | test |
| E7 | boundary | Channel owner leaves with an eligible internal member remaining vs no eligible successor → empty body with eligible successor returns `409 owner_transfer_required`; `{ transferTo }` succeeds (`204`); leaving with only guests/external/deactivated members succeeds (`204`, ownerless); last member leaving auto-archives (`archivedBy: null`) | test |
| E8 | boundary | Reactions, pins, buzzes, and pagination hit exact caps → 20 distinct allowlisted emojis, 100 pins, 5 buzzes/message, and `limit = 100` (messages) / `200` (conversations) succeed (`limit` above cap clamps); 21st emoji, 101st pin, or 6th buzz returns `409 conflict` | test |
| E9 | negative | Unauthenticated caller hits `/v1/conversations*` or `/v1/ws-ticket`, or an authenticated non-member sends a malformed request on send, read, add members, cards, buzzes, reactions, or pins → unauthenticated gets `401 unauthenticated`; the non-member gets `404 not_found` before the body is parsed | test |
| E21 | negative | Non-member without org management rights sends a malformed body on a role change, ownership transfer, leave, settings change, archive, or dissolve → `400 invalid_request` (the same answer whether or not the channel exists); with a valid body the non-member gets `404 not_found` | test |
| E38 | positive | An org owner or admin who is not a member archives or dissolves a channel in their own org → succeeds without joining the channel | test |
| E37 | negative | An org admin from another org tries to dissolve a channel → `404 not_found` and its roster stays intact | test |
| E36 | negative | A regular member supplies `transferTo` while leaving a channel → `403 permission_denied` and membership stays intact | test |
| E10 | negative | Removed member or member of a dissolved channel receives `conversation.left` and attempts to read/send messages or download channel attachments → returns `404 not_found` immediately | verify |
| E11 | negative | A guest starts a DM with another guest or with a colleague with whom they share no conversation → `404 not_found` | test |
| E25 | negative | A guest creates a channel or `ext_dm`, uses `@all`, pins a message, or creates a card or buzz → `403 permission_denied` | test |
| E26 | negative | A member writes to an inactive `ext_dm` after contact removal → `403 permission_denied` while reading remains `200` | test |
| E12 | negative | An otherwise authorized member makes a new content write (message, reaction, pin, buzz, card, or card-action) or adds members on an archived channel → `409 conversation_archived` (a replay of an identical committed message still returns `201`, E4); an owner or admin changes settings on an archived channel → `409 conversation_archived`, while a regular member changing settings gets `403 permission_denied`; leaving or removing a member in an archived internal channel writes no system message; read cursors, buzz acks, governance, leave, and unarchive remain allowed | test |
| E27 | negative | After the caller leaves a conversation, or the channel dissolves, the caller sends a message or reaction → `404 not_found` | test |
| E13 | negative | Caller passes unknown JSON field, float/negative `lastReadSeq`, duplicate keys on `PATCH .../settings`, `Idempotency-Key` starting with `sys.` or mismatched payload, non-UUID `{id}`, nil UUID, a malformed message cursor, a cursor for another conversation, an unsupported cursor version, a negative cursor sequence, or simultaneous `cursor` and `afterSeq`/`beforeSeq` parameters, `PATCH`/`DELETE` on a message, or >64 KiB body → returns `400`, `404` (nil UUID), `405` (edit/delete), `409` (key mismatch), or `413` (>64 KiB) | test |
| E28 | negative | A message send arrives with a non-JSON content type → `415 unsupported_media_type` | test |
| E14 | negative | Caller attaches a `pending`, foreign-org, or non-viewable blob, mixes `attachmentIds` and `attachments`, attaches voice metadata (`durationMs`/`waveform`) to a non-`audio/*` blob, or uploads `text/html`/`image/svg+xml` → invalid/foreign/mismatched blobs return `400 invalid_request`; HTML/SVG are stored as `application/octet-stream` and served `attachment` | test |
| E15 | negative | Caller sends a non-allowlisted emoji or bad percent-encoding to `PUT .../reactions/{emoji}`, or replies to a `system` message → `400 invalid_request` | test |
| E29 | negative | Caller reacts to or pins a `system` message, or pins a thread reply → `409 conflict` | test |
| E22 | negative | A non-sender tries to buzz a message → `403 permission_denied`; the sender buzzes a `system` message → `409 conflict` | test |
| E16 | negative | `POST .../messages` or `PUT .../reactions` races `POST .../leave`, `archive`, or `dissolve` → row locks serialize writes so no message or reaction commits after removal, archive, or dissolution (`404` or `409 conversation_archived`) | test |
| E17 | negative | Client connects to `/v1/ws` with `ticket` or `token` in the query string → HTTP `400`; sends a missing, `null`, duplicate, or disallowed `Origin` → HTTP `403`; sends no auth frame within `5 s` → close `4401` | test |
| E30 | negative | A 65th pending WebSocket upgrade arrives from one IP → HTTP `429` with `Retry-After: 5` | test |
| E31 | negative | Client sends a text message over `16 KiB` (16,385 bytes) → close `1009` | test |
| E32 | negative | Client sends a 31st non-pong frame within `10 s` (pong frames do not count), or opens an 11th gateway socket → close `4429` | test |
| E33 | negative | No frame arrives from the client for `60 s` → close `4408` | test |
| E35 | negative | A second socket presents a ticket already redeemed by another socket → authentication fails with close `4401` | test |
| E18 | negative | Caller sends a spoofed `senderId` on `POST .../messages`, or sends `lastReadSeq` larger than `lastSeq` or smaller than the current `lastReadSeq` → `senderId` returns `400 invalid_request`; an over-large `lastReadSeq` is clamped to `lastSeq` and a smaller one is ignored | test |
| E23 | negative | A guest queries `presence.watch` for other people without including their own ID → none of them is visible | test |
| E34 | negative | A guest queries `presence.watch` including their own ID → only the guest's own presence is visible | test |
| E19 | negative | User switches rooms with unsent draft text and returns → the draft text is still in the composer (drafts are kept in memory in the tab) | test |
| E20 | boundary | Member reads a long message history page by page → each page returns at most `limit` messages (`limit` over 100 clamps to 100) with a `nextCursor` to the next page, in order, without gaps or duplicates | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E3, E9, E10, E11, E14, E21, E22, E23, E25, E27, E34, E35, E36, E37, E38 |
| Bad input: empty, too long, missing, null | E6, E13, E14, E15, E28 |
| Same moment: twice, or two people at once | E2, E4, E16 |
| Data loss: erased, half done, not undoable | E2, E3, E12, E19 |
| Load: a tenant with 100,000 of these | E8, E17, E20, E30, E31, E32, E33 |

## Limits

- HTTP JSON body limit: 64 KiB (`413 payload_too_large`).
- Message body: `1..=4,000` Unicode chars; channel name `1..=80`, description `<= 500`; attachments `<= 10` (blob max `25 MiB` default); voice `durationMs` `1..=86,400,000`, `waveform` `1..=256` values `0..=255`.
- Mentions: max `50` users, `10` groups; reactions: `60`-emoji allowlist, max `20` distinct/message; pins: max `100`/conversation; buzzes: max `5`/message, `1..=499` recipients; polls: `2..=10` options (`1..=80` chars), question `1..=200`.
- Pagination: messages/replies/pins and pending buzzes (`GET /v1/buzzes`) default `50`, max `100`; per-message buzz list has no page limit set; conversations/members default `50`, max `200`.
- WebSocket: ticket TTL `30 s` (`per_session: 64`, global `100,000`), auth timeout `5 s` (close `4401`), idle `60 s` (close `4408`), ping `25 s`, text frames over `16 KiB` close `1009`, `30` non-pong frames / `10 s` and `10` gateway sockets/user (close `4429`), `64` pending/IP (`1,000` global, the 65th pending upgrade from one IP returns `429` with `Retry-After: 5`), `128`-frame outbound queue before `resync`, `100` `presence.watch` userIds.

## Not built yet

Agreed, and not in the product today. The spec tools do not count these rows. Before one is built, it moves to "Examples of done" with a new E id.

| ID | Kind | Example | Will be checked by |
|---|---|---|---|
| P1 | negative | An external DM write (message, card, pin, or reaction) that races contact removal → it either commits before the removal or is refused with `403 permission_denied` | test |
| P2 | positive | An ordinary member leaves an archived external group → their membership is removed, they receive `conversation.left`, and the archived history and its last sequence number are unchanged, with no new system message | test |
| P3 | positive | An authorized member removes a member from an archived external group → the removed member loses access, receives `conversation.left`, and the archived history and its last sequence number are unchanged, with no new system message | test |
| P4 | positive | A non-guest member views presence → only active same-org members and active non-guest external contacts with a mutual accepted connection are shown online | verify |
| P5 | positive | A user picks an `@mention` in the composer, switches conversations, and returns → the picked mention is still structured, and sending notifies the mentioned person | test |
| P6 | positive | Opening Chat → the first conversation page is displayed before the rest are requested | verify |
| P7 | positive | Opening a channel's member list → the first member page is displayed before the rest are requested | verify |

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
