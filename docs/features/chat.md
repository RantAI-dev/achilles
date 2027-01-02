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

- Two browsers exchange messages, attachments, quote replies, reactions, and threads in realtime, and catch up via `afterSeq` after a WebSocket disconnect or `resync` without duplicating `seq` frames (E1, E2).
- Membership first (`404` before body parse) on send, read, add members, cards, buzzes, reactions, and pins; body first (`400`) on role change, transfer, leave, settings, archive, and dissolve for a non-member without org management rights, while an org owner or admin can archive or dissolve their own org's channel without joining it; removed/dissolved member cut-off (`conversation.left` + `404`), guest/inactive `ext_dm` limits, and history-cut isolation (`hiddenThroughSeq`, with pin lists omitting hidden messages) hold across messages, replies, pins, attachments, and quotes (E3, E9, E10, E11, E21, E24, E38).
- `Idempotency-Key` retries replay `201` without duplicate events (after dissolve the retry returns `404`), concurrent DM creation returns one conversation, and leave/archive/dissolve races serialize (E4, E7, E16).
- Archived channels reject new content writes (`409 conversation_archived`) while keeping read cursors, buzz acks, governance, leave, and unarchive working; an identical replayed message still returns `201` (E4, E12).
- Validation enforces body/attachment/reaction/pin/buzz/poll/cursor limits, HTML/SVG neutralization, and `405` on message edit/delete (E5, E6, E8, E13, E14, E15).
- WebSocket enforces no query-string tickets (`400`), Origin allowlist (`403`), auth timeout close `4401`, text-frame close `1009`, rate/socket close `4429`, and idle close `4408`, and a guest watching others sees none of them (only their own presence when their own ID is included) (E17, E18, E23, E31, E32, E33, E34).
- Guests cannot create channels, external DMs, `@all`, pins, cards, or buzzes; an inactive `ext_dm` stays readable and refuses writes; leaving or dissolving ends access; another org's admin and a regular member naming a successor are refused (E25, E26, E27, E36, E37).
- A non-JSON send, reactions or pins on system messages, and buzzes by others or on system messages are refused; a used ticket and a 65th pending upgrade are refused; an unsent draft survives switching rooms (E19, E22, E28, E29, E30, E35).

## Must be fast

- No limit set for sending a message and receiving the realtime WS frame in a second browser; message history returns at most 100 messages per page (E8, E20).

## States to capture

- Empty room, active timeline with unread `"New"` divider, hidden-history banner (`"Messages before you joined are hidden"`), archived room banner + disabled composer, pending Buzz banner, failed send bubble with Retry, attachment upload progress, open Thread/Pins/Details right dock, poll card, and phone room/sheet layout.

## Traps

- Messages are immutable (`PATCH`/`DELETE` return `405`); never seed `loadedSeq` from `Conversation.lastSeq`, and never derive `unreadCount` from `lastSeq - lastReadSeq` when `hiddenThroughSeq !== null`.
- Main timeline hides replies (`threadRootId !== null`) even though replies advance `loadedSeq`; mark-read only fires while the tab is visible (500 ms debounce).
