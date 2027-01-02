# Notifications and Do Not Disturb

Users receive live unread counts, grouped notifications, foreground toasts, and optional OS desktop alerts across chat, calendar, meetings/calls, workspace, docs, and work, with Do Not Disturb scheduling and live access redaction.

- Where: Desktop TopBar > Bell icon (`Popover`), Phone TitleBar `☰` > Notification Center (`Drawer`), and Home module inbox (`/`)
- Shortcut: none (standard `Tab`/`Enter`/`Escape` dialog/popover navigation)
- Spec: docs/specs/notifications.md
- Flow: none yet

## Before you start

- Server running in `api` mode (`VITE_API_MODE=api`) with `notifications` capability, WebSocket `/v1/ws` enabled, and at least two active users in Org A (plus a guest and a second org for isolation checks).

## Must be true

- With Do Not Disturb off, a focused user outside the conversation gets a live `notification.created` frame for a new mention, first share, or first assignment, one more unread row (bell `99+` above 99), and a foreground toast; opening the visible row navigates and marks it read after a successful recount (E1, E35).
- Do Not Disturb silences notifications (`BellOff`, `isSilent: true`, no toast/OS alert) until turned off or `dndEndsAt` expires (E2).
- Cross-user/cross-org `POST /read` returns `404`, guests with only indirect chat access get no chat alert, a recipient inactive at processing time gets no row (reactivation does not restore it), an assigned guest who can still read the item gets the assignment alert, and revoked access redacts rows (`isRestricted: true`, null `actorId`/`target`/`preview`), excludes them from `unreadCount`, and keeps their mark-read button available while unread (E9, E10, E11, E12, E18, E23, E34, E36).
- In a channel, precedence (`chat_mention` > `chat_quote_reply` > `chat_thread_reply`) allows one notification per message per person; `once: true` reactions and consecutive grouped replays hold their count; a top-level DM mention creates both kinds (+2 unread, or a bumped group +1); chat read-seq sync (including failed-event retry after reading), v2 cursor qualifying-bump handling, concurrent mark-read/read-all boundaries (including the null cutoff), and input/DND validation hold (E3, E4, E5, E6, E7, E8, E13, E15, E16, E19, E20, E21, E22, E24, E25, E26, E27, E28, E29, E30, E31, E32, E33, E37, E38, E39).
- Home Mentions filter includes the chat mention kinds (E14).

## Must be fast

- No limit set.

## States to capture

- Bell states (0 unread, 1..99, `"99+"`, DND `BellOff` muted badge), Panel loading skeletons, error + Try again, empty ("You're all caught up."), day-grouped list with "Load more", Desktop notification banner/switch/blocked copy, DND menu, unread vs read vs restricted (`Lock` icon) rows, and Phone Drawer sheet.

## Traps

- Notification Center UI only queries `unreadOnly: false` (no All/Unread toggle in panel despite API support).
- WS `ready`, `resync`, and `notification.restricted` trigger React Query invalidations.
