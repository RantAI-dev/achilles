# Spec: Chat and realtime messaging

Feature map: `docs/features/chat.md`

## Problem and user

Teams rely on direct messages, internal channels, external DMs, and external groups with attachments, voice notes, reactions, threads, pins, polls, buzzes, read cursors, and live WebSocket delivery. Because chat combines mutable membership, history-visibility cuts, archived/dissolved states, cross-org contacts, and WebSocket reconnection without a server replay log, edge bugs cause leaked hidden history, duplicate messages, stuck unread badges, or dropped realtime events. This spec locks the positive, boundary, and negative rules for live chat and WebSocket sync.

## Scope

- Conversations (`/v1/conversations*`): `channel`, `dm`, `ext_dm`, external groups, roster roles (`owner`/`admin`/`member`), ownership transfer, leave, archive/unarchive, dissolve, and history visibility settings (`historyVisibleToNewMembers`).
- Messages & interactions: immutable message send (`POST .../messages` with `Idempotency-Key`), keyset pagination, single-message read, threads/replies, quote replies, attachments & voice notes, downloads, reactions (60-emoji set), pins, `@mentions`/`@all`/`@group`, buzzes & acknowledgements, interactive cards (`chat.poll`), and monotonic read cursors (`PUT .../read`).
- WebSocket lifecycle (`/v1/ws-ticket`, `/v1/ws`): ticket auth, Origin checks, presence watch, event fanout, queue overflow `resync`, and REST catch-up (`afterSeq`) on reconnect.

## Not in scope

- Message editing and single-message deletion (messages are immutable; `PATCH`/`DELETE .../messages/{id}` return `405 method_not_allowed`).
- Ringing 1:1 / group Calls from chat (covered in `docs/specs/calls.md`).
- Admin Chats recovery console (`restore`/`assign-owner` covered in `docs/specs/org-admin.md`).

## Decisions

- Membership checks run before body validation on conversation endpoints so non-members receive `404 not_found` even on malformed payloads (stealth isolation).
- Every message, card, and buzz send requires an `Idempotency-Key` (`1..=128` `[A-Za-z0-9._-]`, never `sys.*`); identical canonical retries return `201` with the original record even if the channel was later archived or dissolved, while a different payload returns `409 conflict`.
- Archived channels block content mutations (`409 conversation_archived`) while still allowing read cursors, buzz acks, member governance, ownership transfer, leave, and unarchive; leaving or removing a member in an archived channel must keep archived message history frozen.
- History visibility cuts (`hiddenThroughSeq`) apply by `thread_seq > hiddenThroughSeq` across message reads, thread replies, pins, attachment downloads (`404`), and quote previews (`isAvailable: false`); enabling history visibility resets all cuts to `0`.
- WebSocket auth never accepts `ticket` or `token` in the query string (`400`), enforces `ACHILLES_WS_ALLOWED_ORIGINS` (`403`), caps frames (`16 KiB`, `30 frames / 10 s`, `10` gateway sockets/user), and uses `{"type":"resync"}` on `128`-frame queue overflow so clients catch up via REST `afterSeq`.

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
| E3 | positive | Owner turns `historyVisibleToNewMembers` off at `seq = 50` and adds User B → User B gets `hiddenThroughSeq = 50`, `lastReadSeq = 50`, `unreadCount = 0`, cannot read messages/replies/pins/attachments at `seq <= 50` (`404`), and sees `isAvailable: false` on quotes pointing before the cut; turning visibility back on resets cuts to `0` | test |
| E4 | positive | Two users simultaneously call `POST /v1/conversations` (`kind: "dm"`) for the same pair, or repeat `POST .../messages` with the same `Idempotency-Key` and canonical payload → DM returns one `201` and one `200` with the same conversation ID; message replay returns `201` with the original `seq` and no duplicate WS frame (even if archived/dissolved afterward) | test |
| E5 | positive | User sends a Buzz (`POST .../buzzes`), creates a `chat.poll` card (`POST .../cards`), votes via `card-actions`, and pins a top-level message → recipients receive pending buzzes (`GET /v1/buzzes`) and can acknowledge (`PUT .../buzzes/ack`), votes update the card, and pins list in `GET .../pins` | test |
| E6 | boundary | Message body is trimmed `1..=4,000` Unicode chars (`\n` and `\t` allowed), or empty when 1..=10 ready attachments are present → succeeds (`201`); 4,001 chars, whitespace-only without attachments, control char `\u0007`, or 11 attachments return `400 invalid_request` | test |
| E7 | boundary | Channel owner leaves with an eligible internal member remaining vs no eligible successor → empty body with eligible successor returns `409 owner_transfer_required`; `{ transferTo }` succeeds (`204`); leaving with only guests/external/deactivated members succeeds (`204`, ownerless); last member leaving auto-archives (`archivedBy: null`) | test |
| E8 | boundary | Reactions, pins, buzzes, and pagination hit exact caps → 20 distinct allowlisted emojis, 100 pins, 5 buzzes/message, and `limit = 100` (messages) / `200` (conversations) succeed (`limit` above cap clamps); 21st emoji, 101st pin, or 6th buzz returns `409 conflict` | test |
| E9 | negative | Unauthenticated caller hits `/v1/conversations*` or `/v1/ws-ticket`, or authenticated non-member sends malformed JSON to `POST /v1/conversations/{id}/messages` → unauthenticated gets `401 unauthenticated`; non-member gets `404 not_found` before body parsing | test |
| E10 | negative | Removed member or member of a dissolved channel receives `conversation.left` and attempts to read/send messages or download channel attachments → returns `404 not_found` immediately | verify |
| E11 | negative | Guest creates a channel or `ext_dm`, DMs a colleague sharing no channel or another guest, uses `@all`, pins a message, or creates a card/buzz → `403 permission_denied` (or `404 not_found` for ineligible DM target); member writing to an inactive `ext_dm` after contact removal gets `403 permission_denied` (including inside write transactions) while reading remains `200` | test |
| E12 | negative | Member sends a message, reaction, pin, buzz, card, card-action, settings change, or adds members on an archived channel → returns `409 conversation_archived`; leaving/removing members in an archived channel does not write new system messages; read cursors, buzz acks, governance, leave, and unarchive remain allowed | test |
| E13 | negative | Caller passes unknown JSON field, float/negative `lastReadSeq`, duplicate keys on `PATCH .../settings`, `Idempotency-Key` starting with `sys.` or mismatched payload, non-UUID `{id}`, nil UUID, cross-conversation/wrong-route/forged cursor, both `afterSeq` & `beforeSeq`, `PATCH`/`DELETE` on a message, or >64 KiB body → returns `400`, `404` (nil UUID), `405` (edit/delete), `409` (key mismatch), `413` (>64 KiB), or `415` (non-JSON) | test |
| E14 | negative | Caller attaches a `pending`, unowned, or cross-org blob, mixes `attachmentIds` and `attachments`, attaches voice metadata (`durationMs`/`waveform`) to a non-`audio/*` blob, or uploads `text/html`/`image/svg+xml` → invalid/foreign/mismatched blobs return `400 invalid_request`; HTML/SVG are stored as `application/octet-stream` and served `attachment` | test |
| E15 | negative | Caller sends a non-allowlisted emoji or bad percent-encoding to `PUT .../reactions/{emoji}`, or reacts/pins/buzzes/replies to a `system` message, or pins a thread reply → returns `400 invalid_request` (bad emoji/reply) or `409 conflict` (system msg / reply pin) | test |
| E16 | negative | `POST .../messages` or `PUT .../reactions` races `POST .../leave`, `archive`, or `dissolve` → row locks serialize writes so no message or reaction commits after removal, archive, or dissolution (`404` or `409 conversation_archived`) | test |
| E17 | negative | Client connects to `/v1/ws?ticket=abc` or `?%74oken=x`, sends missing/`null`/foreign/duplicate `Origin`, fails to auth within `5 s`, sends >`16 KiB` frame, exceeds `30 frames / 10 s`, opens an 11th gateway socket, or exceeds `64` pending upgrades per IP → rejected with `400`, `403`, `429` (`Retry-After: 5`), or WS close `4401`/`1009`/`4429` | test |
| E18 | negative | Caller sends spoofed `senderId` on `POST .../messages`, sends `lastReadSeq` larger than `lastSeq` or smaller than current `lastReadSeq`, or queries `presence.watch` on a one-sided/guest contact → `senderId` returns `400`; `lastReadSeq` clamps via `LEAST` and ignores regressions via `GREATEST`; presence requires bilateral non-guest visibility | test |
| E19 | negative | User switches rooms with an unsent `@mention` draft and returns to send, or reloads the page → switching rooms must preserve picked `@mentions` alongside kept draft text (not silently strip mentions to plain text) | test |
| E20 | boundary | Channel with 100,000 messages or user in thousands of conversations paginates messages and reconnects → message pagination uses `(conversation_id, seq)` keyset scans in O(limit), and conversation listing / channel member cap / outbox fanout stay bounded without unbounded `fetchAllPages` or per-member N+1 lock amplification | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E3, E9, E10, E11, E14, E18 |
| Bad input: empty, too long, missing, null | E6, E13, E14, E15 |
| Same moment: twice, or two people at once | E2, E4, E16 |
| Data loss: erased, half done, not undoable | E2, E3, E12, E19 |
| Load: a tenant with 100,000 of these | E8, E17, E20 |

## Limits

- HTTP JSON body limit: 64 KiB (`413 payload_too_large`).
- Message body: `1..=4,000` Unicode chars; channel name `1..=80`, description `<= 500`; attachments `<= 10` (blob max `25 MiB` default); voice `durationMs` `1..=86,400,000`, `waveform` `1..=256` values `0..=255`.
- Mentions: max `50` users, `10` groups; reactions: `60`-emoji allowlist, max `20` distinct/message; pins: max `100`/conversation; buzzes: max `5`/message, `1..=499` recipients; polls: `2..=10` options (`1..=80` chars), question `1..=200`.
- Pagination: messages/replies/pins/buzzes default `50`, max `100`; conversations/members default `50`, max `200`.
- WebSocket: ticket TTL `30 s` (`per_session: 64`, global `100,000`), auth timeout `5 s`, idle `60 s`, ping `25 s`, max frame `16 KiB`, `30 frames / 10 s`, `10` gateway sockets/user, `64` pending/IP (`1,000` global), `128`-frame outbound queue before `resync`, `100` `presence.watch` userIds.

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
