# Spec: Notifications and Do Not Disturb

Feature map: `docs/features/notifications.md`

## Problem and user

Users rely on the Notification Center bell, Home inbox, live in-app toasts, OS desktop notifications, and Do Not Disturb schedules to stay informed of mentions, DMs, buzzes, calendar updates, meetings, workspace shares, and work assignments, and to keep the unread badge accurate. Because notifications aggregate events across 6 server sources with live visibility checks, grouped updates, and v2 cursor pagination, faults here can drop unseen notifications or misstate the unread count. This spec locks the positive, boundary, and negative rules for live Notifications.

## Scope

- HTTP API (`/v1/notifications`, `/v1/notifications/unread-count`, `/v1/notifications/{id}/read`, `/v1/notifications/read-all`, `GET/PUT /v1/notification-settings`).
- Six registered server sources: `chat`, `calendar`, `calls` (when media enabled), `workspace`, `docs`, and `work`.
- Visibility redaction (`isRestricted: true`, `actorId: null`, `target: null`, `preview: null`), live WS frames (`notification.created`, `notification.updated`, `notification.read`, `notification.restricted`), grouping/precedence/deduplication, v2 cursor moved-row handling, and DND (`isDndEnabled`, `dndEndsAt`, `isDndActive`).
- TopBar Popover / Phone Drawer Notification Center, Home inbox filters, foreground toasts, and leader-elected OS desktop notifications.

## Not in scope

- Email or mobile push notification delivery (not implemented).
- Separate server notification sources for Contacts, Mail, or Approvals (not registered).

## Decisions

- Every notification read (`GET /v1/notifications`, `GET /v1/notifications/unread-count`, `POST /read-all`) checks live target visibility per source and fails closed (`500`, never partial counts) on storage/permission errors; inaccessible rows redact to `isRestricted: true` (`actorId: null`, `target: null`, `preview: null`) and never count toward `unreadCount`.
- `POST /v1/notifications/read-all` requires an explicit `upToOccurredAt` key (`RFC 3339` or `null`); rows with `occurredAt` newer than `upToOccurredAt` stay unread, and an explicit `null` marks all unread rows in scope read without a time cutoff. The UI passes `newestLoadedOccurredAt`; an unknown field returns `400`.
- In a channel, a message makes at most one notification per person, in the order `chat_mention` > `chat_quote_reply` > `chat_thread_reply`. A top-level DM that mentions the other member gives both `chat_dm` and `chat_mention`. `chat_reaction` is `once`: at most 1 notification ever per `(message, reactor)`.
- Preview text is trimmed and capped at `140` Unicode scalar values; pagination defaults to `30`, clamps `limit > 100` to `100`, and returns `400 invalid_request` on `cursor` if `> 100` moved rows occurred since a v2 cursor snapshot (the client resets to page 1).

## Design

- Kind: `existing pattern`: the live TopBar `NotificationBell` + `NotificationCenter` (`Popover` on desktop / Drawer on phone), `DndMenu`, `DesktopNotifyBanner`/`DesktopNotifySetting`, `HomeModule` inbox, and `NotificationSyncBridge` in `apps/web/src/components/notifications/`, `apps/web/src/components/layout/`, and `apps/web/src/modules/home/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | With Do Not Disturb off, a focused user outside the conversation receives a new channel mention, a first direct file share, or a first assignment from another person → a `notification.created` frame adds one unread row, the bell displays `99+` when the total unread count exceeds 99, and a foreground toast appears | verify |
| E2 | positive | User enables Do Not Disturb (`PUT /v1/notification-settings` with future `dndEndsAt` or indefinite `null`) → `isDndActive` becomes `true`, bell switches to `BellOff` with muted badge, incoming notifications arrive silent (`isSilent: true`, no toast/OS alert), and DND turns off automatically when `dndEndsAt` expires | verify |
| E3 | positive | In a channel, a reply mentions and quotes its thread author → that author receives only `chat_mention` (one notification for the message) | test |
| E4 | positive | User A reads a DM in Chat up to `seq = 1` while `chat_dm` has `group_seq = 2`, then reads up to `seq = 2` → reading `seq = 1` leaves `chat_dm` unread; reading `seq = 2` marks `chat_dm` and `chat_thread_reply` (`group_seq <= 2`) read | test |
| E5 | positive | A grouped row is bumped above a v2 cursor (`sx`) while page 1 is open → it appears before the next page's regular rows, without using that page's limit, and no row is skipped | test |
| E6 | boundary | With exactly one visible newer unread row committed before the recount, `POST /v1/notifications/read-all` with `{ "upToOccurredAt": "<loadedTimestamp>" }` → rows through the cutoff inclusive are marked read, the newer row stays unread, and the response is `{ unreadCount: 1 }` | test |
| E7 | boundary | Two concurrent `POST /v1/notifications/{id}/read` requests race on the same unread row → both return `204` and exactly one `notification.read` frame is sent, after the unread count is recalculated successfully | test |
| E8 | boundary | `GET /v1/notifications?limit=1000` (or a positive integer overflow) → the regular limit is `100` | test |
| E9 | negative | Unauthenticated caller hits any `/v1/notifications*` or `/v1/notification-settings` route → returns `401 unauthenticated` | test |
| E10 | negative | User B (including org owner, admin, guest, sender, or peer-org admin in `ext_dm`) posts to `/v1/notifications/{notificationId}/read` with the ID of A's unread notification → `404 not_found`, no state change, and no read frame | test |
| E11 | negative | A guest with a `conversation_members` row plus only an indirect `team#member` userset tuple (no direct `guest` tuple) is targeted by a chat event → no chat notification is received | test |
| E12 | negative | User loses access to a target (channel dissolved/left, guest tuple removed, meeting kicked, doc comment deleted, asset trashed/grant revoked) → `GET /v1/notifications` redacts the row (`isRestricted: true`, `actorId: null`, `target: null`, `preview: null`), `unread-count` excludes it, and opening the row does not navigate | verify |
| E13 | negative | Caller sends a malformed notification ID to `/read` → `400 invalid_request` | test |
| E14 | negative | Home inbox "Mentions" tab filters loaded notifications → `chat_mention` and `chat_buzz` appear | test |
| E15 | negative | User clicks a notification whose calendar event or doc comment was deleted before the list refreshed → UI shows an unavailable state instead of failing | test |
| E16 | positive | A long unrelated transaction writes no outbox events and stays open while newer transactions commit notifications → the newer notifications arrive before it finishes | test |
| E18 | positive | Another person assigns a live item to an active guest who remains assigned and can read the non-company project when the event is processed → `work_assigned` arrives | test |
| E19 | positive | With no unread DM group, a top-level DM message mentions the recipient → `chat_dm` and `chat_mention` are created and the unread count increases by two | test |
| E20 | positive | With an open DM group, a top-level DM message mentions the recipient → the existing group is bumped and one unread mention is added | test |
| E21 | negative | New unresolved targets appear on all three read-all attempts → `503 unavailable` with `Retry-After: 5` and no read-all changes are committed | test |
| E22 | positive | `POST /v1/notifications/read-all` with explicit `null` `upToOccurredAt` → all unread rows in scope are marked read without a time cutoff | test |
| E23 | negative | A recipient is inactive when a chat notification is processed → no row is created, and later reactivation does not restore that dropped alert | test |
| E24 | negative | Delivery of a previously failed DM event is retried after the recipient has read through its sequence → no unread DM row is recreated | test |
| E25 | positive | A user reacts, removes the reaction, and reacts again on the same message → at most one `chat_reaction` alert per reactor and message, even after the first was read | test |
| E26 | positive | The same grouped event is delivered twice consecutively → the grouped count stays one | test |
| E27 | negative | Read-all fields are missing, invalid, or extra (`POST /v1/notifications/read-all`) → `400 invalid_request` | test |
| E28 | negative | Do Not Disturb is disabled with a non-null `dndEndsAt`, or enabled with an expired `dndEndsAt` (`PUT /v1/notification-settings`) → `400 invalid_request` | test |
| E29 | negative | A notification mutation (`/read`, `/read-all`, or `PUT /v1/notification-settings`) comes from a disallowed origin → `403` | test |
| E30 | negative | Read-all JSON over `16 KiB` is sent → `413 payload_too_large` | test |
| E31 | negative | Read-all is sent as `text/plain` → `415 unsupported_media_type` | test |
| E32 | negative | More than `100` qualifying moved rows sit above a v2 cursor → `400 invalid_request` on `cursor` and the client restarts at page one | test |
| E33 | negative | An invalid `limit`, `unreadOnly`, or cursor is sent (`GET /v1/notifications`) → `400 invalid_request` listing all invalid fields | test |
| E34 | negative | The guest loses item access before the assignment event is processed → no notification arrives | test |
| E35 | positive | An unread, unrestricted notification row is opened → it navigates to the target and marks it read, with a `notification.read` frame after a successful recount | verify |
| E36 | positive | A restricted notification is unread → its separate mark-read button remains available | verify |
| E37 | negative | The recount fails after marking one unread notification read → `204`, the change persists, and no `notification.read` frame is published | test |
| E38 | negative | A work item is reassigned before the original assignment event is processed → the former assignee receives no alert for that event | test |
| E39 | negative | User A marks all read with a null cutoff → User B's unread rows are unchanged | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E9, E10, E11, E12, E18, E23, E34, E36 |
| Bad input: empty, too long, missing, null | E8, E13, E27, E28, E29, E30, E31, E33 |
| Same moment: twice, or two people at once | E3, E5, E6, E7, E16, E20, E21, E26, E37 |
| Data loss: erased, half done, not undoable | E4, E6, E15, E22, E24, E39 |
| Load: a tenant with 100,000 of these | E5, E8, E32 |

## Limits

- HTTP body limit: `16 KiB` (`413 payload_too_large`).
- Pagination: default `limit = 30`, clamped max `100`; at most `100` qualifying moved rows above a v2 cursor (more returns `400` on `cursor`).
- Column bounds: `preview` `<= 140` Unicode scalar values, `group_key` `<= 200` chars.
- Consumer: `POLL_INTERVAL = 500 ms`, `BATCH_LIMIT = 500` outbox rows/tx, `MAX_INGEST_ATTEMPTS = 10` (backoff `2 s..60 s`), dead ingest failure rows pruned after `7 days` (`100`/min).
- Foreground toast duration: `6,000 ms`; UI bell badge caps display at `"99+"` (aria-label keeps exact count).
- Retention: no limit set; no automatic deletion of notifications is set.

## Not built yet

Agreed, and not in the product today. The spec tools do not count these rows. Before one is built, it moves to "Examples of done" with a new E id.

| ID | Kind | Example | Will be checked by |
|---|---|---|---|
| P1 | positive | An unread restricted notification is marked read while another visible unread row exists → the badge remains unchanged throughout, including before refresh | test |
| P2 | positive | Access to a conversation is revoked → the desktop alerts of its notifications close and unrelated alerts stay open | verify |
| P3 | positive | Mark all read is used while the notification list is loading or failed to load → it is disabled in the notification panel and on Home | verify |
| P4 | positive | Events A, B, then A again are delivered for one open grouped notification → the count is 2 | test |
| P5 | positive | The Mentions tab on Home is opened → Docs and Work mentions and comments are listed alongside Chat mentions | verify |
| P6 | positive | The unread count of a person with many notifications is calculated → it is computed without reading each target separately | test |

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
