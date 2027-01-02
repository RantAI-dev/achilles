# Spec: Notifications and Do Not Disturb

Feature map: `docs/features/notifications.md`

## Problem and user

Users rely on the Notification Center bell, Home inbox, live in-app toasts, OS desktop notifications, and Do Not Disturb schedules to stay informed of mentions, DMs, buzzes, calendar updates, meetings, workspace shares, and work assignments without missing unseen items or seeing revoked private content. Because notifications aggregate events across 6 server sources with live visibility checks, grouped bumping, v2 cursor pagination, and cross-tab realtime sync, bugs cause leaked previews after access revocation, stale unread badges, dropped unseen notifications on "Mark all read", or cluster-wide ingestion stalls on `@all` fanouts. This spec locks the positive, boundary, and negative rules for live Notifications.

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
- Marking an unread restricted notification as read must not optimistically decrement the visible `unreadCount` badge, and receiving `notification.restricted` must close matching tracked OS desktop alerts so revoked previews do not linger on screen.
- `POST /v1/notifications/read-all` requires an explicit `upToOccurredAt` key (`RFC 3339` or `null`, `deny_unknown_fields`); the UI must pass `newestLoadedOccurredAt` (and disable the button while the list is still loading) so unseen notifications arriving concurrently are never wiped.
- Within a single chat message transaction, notification precedence is strictly `chat_mention > chat_quote_reply > chat_thread_reply` (1 notification per recipient), and `chat_reaction` is `once: true` (at most 1 notification ever per `(message, reactor)`).
- Preview text is trimmed and capped at `140` Unicode scalar values; pagination defaults to `30`, clamps `limit > 100` to `100`, and returns `400 invalid_request` on `cursor` if `> 100` moved rows occurred since a v2 cursor snapshot (client resets cleanly to page 1).

## Design

- Kind: `existing pattern`: the live TopBar `NotificationBell` + `NotificationCenter` (`Popover` on desktop / `vaul` Drawer on phone), `DndMenu`, `DesktopNotifyBanner`/`DesktopNotifySetting`, `HomeModule` inbox, and `NotificationSyncBridge` in `apps/web/src/components/notifications/`, `apps/web/src/components/layout/`, and `apps/web/src/modules/home/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | User B mentions User A in Chat, shares a Drive file, or assigns a Work item → User A receives a live `notification.created` WS frame, bell badge increments (showing `"99+"` above 99), foreground toast appears unless viewing that chat, and clicking the row opens the target and marks it read (`204` + `notification.read`) | verify |
| E2 | positive | User enables Do Not Disturb (`PUT /v1/notification-settings` with future `dndEndsAt` or indefinite `null`) → `isDndActive` becomes `true`, bell switches to `BellOff` with muted badge, incoming notifications arrive silent (`isSilent: true`, no toast/OS alert), and DND turns off automatically when `dndEndsAt` expires | verify |
| E3 | positive | A single chat reply simultaneously mentions, quotes, and replies to User A, or User B reacts/unreacts/re-reacts on the same message → User A receives exactly 1 `chat_mention` (`chat_mention > chat_quote_reply > chat_thread_reply`) and at most 1 `chat_reaction` ever (`once: true`); duplicate `source_event_id` replays are dropped without double-incrementing `event_count` | test |
| E4 | positive | User A reads a DM in Chat up to `seq = 1` while `chat_dm` has `group_seq = 2`, then reads up to `seq = 2` → reading `seq = 1` leaves `chat_dm` unread; reading `seq = 2` marks `chat_dm` and `chat_thread_reply` (`group_seq <= 2`) read, and retrying an already-read outbox event does not resurrect the notification | test |
| E5 | positive | An older grouped notification on page 2 is bumped while page 1 is open → page 2 with a v2 cursor (`sx`) prepends the moved row before keyset rows so no row is skipped; if `> 100` rows moved, server returns `400 invalid_request` on `cursor` and client resets cleanly to page 1 | test |
| E6 | boundary | User calls `POST /v1/notifications/read-all` with `{ "upToOccurredAt": "<loadedTimestamp>" }` while a newer notification commits concurrently → rows `<= upToOccurredAt` are marked read, the newer row stays unread, and server returns `{ unreadCount: 1 }` (or `503 unavailable` with `Retry-After: 5` if concurrent target churn exhausts 3 retries); UI keeps "Mark all read" disabled until the list has loaded | test |
| E7 | boundary | Two concurrent `POST /v1/notifications/{id}/read` requests race on the same unread row → `FOR UPDATE` serializes them so both return `204` and only the first emits a `notification.read` WS frame | test |
| E8 | boundary | `GET /v1/notifications?limit=1000` (or `i64` overflow) vs `limit=0`, `unreadOnly=maybe`, or forged v1/v2 cursor (extra keys, nil `id`, `v: 1` with `sx`, `v: 2` without `sx`, year `0000`) → `limit > 100` clamps silently to `100`; bad `limit`/`unreadOnly`/`cursor` return `400 invalid_request` listing all invalid fields | test |
| E9 | negative | Unauthenticated caller hits any `/v1/notifications*` or `/v1/notification-settings` route → returns `401 unauthenticated` | test |
| E10 | negative | User B (including org owner, admin, guest, sender, or peer-org admin in `ext_dm`) calls `POST /v1/notifications/{userA_id}/read` → returns `404 not_found`, leaves User A's row unread, and leaks zero WS frames | test |
| E11 | negative | Guest with a `conversation_members` row plus an indirect `team#member` userset tuple (no direct `guest` tuple), OR a deactivated member, is targeted by a chat/work/workspace event → guest without direct tuple and deactivated members receive zero notifications (even after reactivation) | test |
| E12 | negative | User loses access to a target (channel dissolved/left, guest tuple removed, meeting kicked, doc comment deleted, asset trashed/grant revoked, work item/comment removed) → `GET /v1/notifications` redacts the row (`isRestricted: true`, `actorId: null`, `target: null`, `preview: null`), `unread-count` excludes it, clicking the row does nothing, marking an unread restricted row read does not under-count the badge, and `notification.restricted` closes tracked OS desktop alerts | verify |
| E13 | negative | Caller sends non-UUID `{id}` to `/read`, sends `{}` (missing `upToOccurredAt`), bad RFC 3339, or unknown field to `/read-all`, sends `isDndEnabled: false` with non-null `dndEndsAt` or past `dndEndsAt` to `PUT /notification-settings`, sends wrong `Content-Type`, >16 KiB body, or disallowed `Origin` → returns `400`, `403`, `413`, or `415` | test |
| E14 | negative | Home inbox "Mentions" tab filters loaded notifications when user has `chat_mention`, `chat_buzz`, `docs_comment_mention`, `docs_comment_reply`, `docs_mention`, `work_mention`, and `work_comment` → all live mention/comment kinds appear accurately (not filtered by dead prototype strings) | test |
| E15 | negative | User clicks a notification whose calendar event or doc comment was deleted before the list refreshed → UI shows a graceful unavailable/deleted state instead of crashing | test |
| E16 | negative | An open long-running DB transaction that does not write to `outbox_events` stays open while newer transactions commit notifications → `writer_gate` delivers newer notifications immediately without waiting for `pg_snapshot_xmin` | test |
| E17 | boundary | User with 100,000 notifications / 10,000 unread targets or a 500-member `@all` channel triggers `unread-count`, deep v2 pagination, or consumer fanout → visibility checks batch/cache without N+1 queries or nested pool exhaustion inside the consumer tx, `unread-count` and `@all` recounts stay bounded without stalling global ingestion, `bump_xid` moved-row queries stay indexed, and retention/rate limits bound table growth | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E9, E10, E11, E12 |
| Bad input: empty, too long, missing, null | E8, E13 |
| Same moment: twice, or two people at once | E3, E5, E6, E7, E16 |
| Data loss: erased, half done, not undoable | E4, E6, E15 |
| Load: a tenant with 100,000 of these | E5, E8, E17 |

## Limits

- HTTP body limit: `16 KiB` (`413 payload_too_large`).
- Pagination: default `limit = 30`, clamped max `100`; max `100` moved rows per v2 cursor page (`> 100` returns `400` on `cursor`).
- Column bounds: `preview` `<= 140` Unicode scalar values, `group_key` `<= 200` chars.
- Consumer: `POLL_INTERVAL = 500 ms`, `BATCH_LIMIT = 500` outbox rows/tx, `MAX_INGEST_ATTEMPTS = 10` (backoff `2 s..60 s`), dead ingest failure rows pruned after `7 days` (`100`/min).
- Foreground toast duration: `6,000 ms`; UI bell badge caps display at `"99+"` (aria-label keeps exact count).

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
