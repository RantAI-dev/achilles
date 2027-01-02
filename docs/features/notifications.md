# Notifications and Do Not Disturb

Users receive live unread counts, grouped notifications, foreground toasts, and optional OS desktop alerts across chat, calendar, meetings/calls, workspace, docs, and work, with Do Not Disturb scheduling and live access redaction.

- Where: Desktop TopBar > Bell icon (`Popover`), Phone TitleBar `☰` > Notification Center (`Drawer`), and Home module inbox (`/`)
- Shortcut: none (standard `Tab`/`Enter`/`Escape` dialog/popover navigation)
- Spec: docs/specs/notifications.md
- Flow: none yet

## Before you start

- Server running in `api` mode (`VITE_API_MODE=api`) with `notifications` capability, WebSocket `/v1/ws` enabled, and at least two active users in Org A (plus a guest and a second org for isolation checks).

## Must be true

- Mentions, shares, and assignments deliver live `notification.created` WS frames, increment the bell badge (`"99+"` above 99), show foreground toasts unless viewing that conversation, and mark read on click (`204` + `notification.read`) (E1).
- Do Not Disturb silences notifications (`BellOff`, `isSilent: true`, no toast/OS alert) until turned off or `dndEndsAt` expires (E2).
- Cross-user/cross-org `POST /read` returns `404`, guests without direct tuples and deactivated members get zero notifications, and revoked access redacts rows (`isRestricted: true`, null `actorId`/`target`/`preview`), excludes them from `unreadCount`, and closes tracked OS alerts (E9, E10, E11, E12).
- Precedence (`chat_mention > chat_quote_reply > chat_thread_reply`), `once: true` reactions, chat read-seq sync, v2 cursor moved-row handling, concurrent mark-read/read-all boundaries, and input/DND validation hold cleanly (E3, E4, E5, E6, E7, E8, E13, E15, E16).
- Home Mentions filter includes all live server mention/comment kinds, and visibility counting/consumer fanout stay bounded at scale (E14, E17).

## Must be fast

- Opening Notification Center and marking read complete within 1 s locally; outbox ingestion lag stays well below the 60 s warning threshold even on large `@all` batches (E17).

## States to capture

- Bell states (0 unread, 1..99, `"99+"`, DND `BellOff` muted badge), Panel loading skeletons, error + Try again, empty ("You're all caught up."), day-grouped list with "Load more", Desktop notification banner/switch/blocked copy, DND menu, unread vs read vs restricted (`Lock` icon) rows, and Phone Drawer sheet.

## Traps

- Notification Center UI currently only queries `unreadOnly: false` (no All/Unread toggle in panel despite API support).
- WS `ready`, `resync`, and `notification.restricted` trigger React Query invalidations.
- Known bugs from code audit: Home "Mentions" filter (`HomeModule.tsx:216-222`) misses `docs_*` and `work_*` kinds; clicking Check on an unread restricted item optimistically under-counts the badge (`useNotifications.ts:146-156`); clicking "Mark all read" before the list finishes loading sends `upToOccurredAt: null`; `notification.restricted` does not close tracked OS alerts; deleting a Work comment does not redact `work_mention`/`work_comment` preview; grouped upsert can double-increment `event_count` on replays; `useNotificationActors` hardcodes `avatarUrl: null` and renders external peers as `"Someone"`.
