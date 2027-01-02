# Chat and realtime messaging

Users exchange direct messages, internal group chats, external DMs, and external groups with file/voice attachments, reactions, threads, pins, polls, buzzes, and live WebSocket sync.

- Where: Left rail > Chat (`/chat` or `/chat/<conversationId>`); Details, Pins, and Thread panels open in the right dock
- Shortcut: `Enter` sends (desktop); `Shift+Enter` inserts newline; `Escape` closes picker/quote -> right dock -> active room; `Shift+F10` opens message menu
- Spec: docs/specs/chat.md
- Flow: none yet

## Before you start

- Server running in `api` mode (`VITE_API_MODE=api`) with `chat` capability, WebSocket `/v1/ws` enabled, and S3 configured for file/voice attachments.
- At least two active users in the same org (plus a guest and a second-org user for external/access checks).

## Must be true

- Two browsers exchange messages, attachments, quote replies, reactions, and threads in realtime, and catch up cleanly via `afterSeq` after a WebSocket disconnect or `resync` without duplicating `seq` frames (E1, E2).
- Membership stealth (`404` before body parse), removed/dissolved member cut-off (`conversation.left` + `404`), guest/inactive `ext_dm` limits, and history-cut isolation (`hiddenThroughSeq`) hold across messages, replies, pins, attachments, and quotes (E3, E9, E10, E11).
- `Idempotency-Key` retries replay `201` without duplicate events, concurrent DM creation returns one conversation, and leave/archive/dissolve races serialize cleanly (E4, E7, E16).
- Archived channels reject content writes (`409 conversation_archived`) while keeping read cursors, buzz acks, governance, leave, and unarchive working (E12).
- Validation enforces body/attachment/reaction/pin/buzz/poll/cursor limits, HTML/SVG neutralization, and `405` on message edit/delete (E5, E6, E8, E13, E14, E15).
- WebSocket enforces no query-string tickets (`400`), Origin allowlist (`403`), frame size/rate/socket caps (`1009`/`4429`), and bilateral non-guest presence (E17, E18).

## Must be fast

- Sending a message and receiving the realtime WS frame in a second browser completes within 1 s locally; message history pages (`limit <= 100`) run as O(limit) keyset scans (E20).

## States to capture

- Empty room, active timeline with unread `"New"` divider, hidden-history banner (`"Messages before you joined are hidden"`), archived room banner + disabled composer, pending Buzz banner, failed send bubble with Retry, attachment upload progress, open Thread/Pins/Details right dock, poll card, and phone room/sheet layout.

## Traps

- Messages are immutable (`PATCH`/`DELETE` return `405`); never seed `loadedSeq` from `Conversation.lastSeq`, and never derive `unreadCount` from `lastSeq - lastReadSeq` when `hiddenThroughSeq !== null`.
- Main timeline hides replies (`threadRootId !== null`) even though replies advance `loadedSeq`; mark-read only fires while the tab is visible (500 ms debounce).
- Known bugs from code audit: switching rooms currently drops `@mentions` from in-memory drafts (`Composer.tsx:134-142`), leaving/removing in archived external groups still writes system messages, `is_ext_dm_send_allowed` is not re-checked inside tx on send/react/pin/card, and `PgPresenceVisibility` checks only one-sided connections without filtering guests.
