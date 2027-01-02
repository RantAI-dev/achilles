# Spec: Meetings

Feature map: `docs/features/meetings.md`

## Problem and user

Teams run instant and scheduled video meetings with screen sharing, lobby/host controls, in-meeting chat, raised hands, and optional recording. Meetings have been the highest-churn bug area in Achilles because real-time signaling, media reconnection, recurring calendar invitations, host evictions, session-scoped history, and recording consent interact concurrently. This spec locks the positive, boundary, and negative rules for live meetings so automated tests and multi-browser verification flows catch regressions before merge.

## Scope

- Instant and scheduled meetings (`/meetings` and `/v1/meetings/*`): create, list, get, patch, join token, roster sync, screen share, raise hand, and reactions.
- Host controls: lobby admit/reject, lock/unlock, mute one / mute all, add people, kick, and end meeting (instant vs scheduled, live vs idle).
- In-meeting chat per live session (`POST/GET /v1/meetings/{id}/messages`) with `Idempotency-Key` and session-scoped visibility.
- Recurring calendar-backed meeting access (per-occurrence invitations, cancellations, series edits, and 30-day past expiry).
- Meeting recording lifecycle: start, stop, delete, consent notice/withdrawal, capacity/storage errors, and session-scoped library access.
- Signed LiveKit webhooks (`/internal/webhooks/livekit`) and network drop/reconnect resync.

## Not in scope

- AI minutes and live transcription (planned for a later wave).
- Breakout rooms, virtual backgrounds, co-viewing, and `.ics` calendar import/export.
- Ringing 1:1 / group Calls from Chat DMs (their own routes; this spec only pins that meetings-only endpoints refuse `kind: "call"` IDs with `409 conflict`).

## Decisions

- Maximum roster size is 100 `meeting_participants` rows (1 host + up to 99 invitees, including `waiting` and `rejected` rows), enforced atomically on `create` and `add-people` (`409 meeting_participant_limit_reached`; batches of >=100 IDs return `400 invalid_request`). `admit` and re-adding a `rejected` user reuse their existing row and never hit the 100-row cap.
- Adding people with any unknown, deactivated, or cross-org UUID returns `400 invalid_request` with the exact same per-index error (`code: not_found`) and adds nobody, preventing cross-tenant user enumeration. Malformed non-UUID path IDs return `400 invalid_request`; nil or unknown valid UUIDs return `404 not_found`.
- Join eligibility evaluates in strict precedence: `ended -> series_ended -> locked -> rejected -> not_admitted` so a locked meeting never mutates `pending -> waiting`. Locking refuses new non-host joins (`409 meeting_locked`) without evicting current participants.
- Kicked participants are disconnected and marked `rejected` (`409 meeting_rejected` until cleared). A host can re-admit a kicked user mid-session via `POST .../admit` (`rejected -> admitted`, working on calendar-managed meetings too) or via `add-people` (instant meetings); ending a scheduled meeting resets all non-host admissions (including `rejected`) and lock while keeping `isChatEnabled`. Turning lobby off admits `pending`/`waiting` only and leaves `rejected` users rejected.
- Hidden media recorder participants (`kind: "EGRESS"` / `permission.hidden: true` / `EG_*` identity) are ignored by join/leave webhooks so they never appear in the human roster or block the 60 s empty-room timer. Stale-`sid` `participant_left` webhooks after a reconnect are ignored.
- Chat history and recordings are strictly session-scoped: lobby-waiting, kicked/rejected, and late-session invitees see only sessions in which they were admitted.
- Recording concurrency uses an installation-wide single active recording slot (`503 recording_busy`, `Retry-After: 60`) and global compose queue (`48 GiB` / `8 h`, `503 recording_queue_full`, `Retry-After: 300`); per-recording duration/size caps and 12 h max meeting duration bound how long one org can hold the slot until multi-slot isolation is added.

## Design

- Kind: `existing pattern`: the live Meetings sidebar section, `/meetings` list, `MeetingLayer`, `MeetingLobby`, `HostMenu`, `MeetingParticipantsPanel`, `MeetingControlBar`, and `MeetingPastView` in `apps/web/src/modules/meetings/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | Host creates an instant meeting, adds a same-org member or guest, and both join in two browsers → both see each other in the roster, can toggle mic/camera, share screen, and send in-meeting chat messages | verify |
| E2 | positive | With lobby enabled, a newly invited participant tries to join → join token is refused with `409 meeting_not_admitted` while they wait in `MeetingLobby`; once the host admits them, joining succeeds | verify |
| E3 | positive | Host locks a live meeting → current participants remain connected, any new non-host join receives `409 meeting_locked` (evaluated before `rejected`/`not_admitted` without moving `pending -> waiting`), the host can still join, and unlocking lets non-hosts join again | test |
| E4 | positive | Host starts recording, a participant sees the consent notice, and the host stops recording → recording moves through `starting` → `recording` → `stopping` → `processing` → `ready` and notifies participants; a second `stop` while `stopping` is a `200` idempotent no-op | verify |
| E5 | positive | Connected participant with a raised hand or pending recording consent withdrawal drops network and reconnects (with a stale-`sid` `participant_left` webhook arriving late) → room reconnects, ignores the stale webhook, and resyncs raised hands, roster, and consent/withdrawal state without losing them | verify |
| E6 | positive | Host ends a scheduled meeting session vs an instant meeting → ending a live scheduled meeting closes the session, gracefully stops any active recording (`meeting_ended`), and resets lock and all non-host admissions (including `rejected`) while keeping `isChatEnabled`; ending an idle scheduled meeting is a `200` no-op; ending an idle or live instant meeting closes it permanently (`endReason: host_ended`, re-join returns `409 meeting_ended`) and a second end is a `200` no-op | test |
| E7 | boundary | Meeting has 100 `meeting_participants` rows (host + 99 invitees, including waiting/rejected) and host adds a new user vs re-adds a rejected user vs admits a waiting user → adding any new user fails atomically with `409 meeting_participant_limit_reached`; re-adding a rejected user or admitting a waiting user reuses their existing row and succeeds (`200`); `create`/`add-people` batches of >=100 IDs fail with `400 invalid_request` | test |
| E8 | boundary | Last non-EGRESS participant leaves or is kicked, or a meeting runs continuously for 12 hours → empty room reaps after 60 s (instant -> `ended/empty`, scheduled -> `idle`); hidden `EGRESS` recorder participants do not count as connected; live meeting reaps at 12 h (`endReason: max_duration`) | test |
| E9 | boundary | Host re-adds a person already invited to the meeting → returns `200` with unchanged roster, emits no duplicate audit row, no duplicate notification, and no `meeting.roster_changed` frame | test |
| E10 | boundary | Single occurrence of a recurring calendar meeting is cancelled, turned off (`conference: null`), or reset while idle vs while live → standing attendees can still join other series occurrences; an occurrence-only meeting ends permanently if idle (`endReason: event_cancelled` on cancel, `host_ended` on link removal, join returns `409 meeting_ended`), while a live occurrence-only meeting keeps running until the session closes and then ends permanently | test |
| E11 | negative | Caller passes a malformed non-UUID path ID vs a nil UUID (`00000000-0000-0000-0000-000000000000`) or unknown valid UUID to any meeting route such as `/kick` or `/join` → malformed non-UUID returns `400 invalid_request`; nil or unknown valid UUID returns `404 not_found`, never `500 internal` | test |
| E12 | negative | Unauthenticated caller, unsigned/invalid LiveKit webhook, guest creating a meeting, non-host calling host/stop/delete actions, uninvited org admin/owner, cross-org user, cross-meeting recording ID, deactivated joiner with a 60 s token, or lobby/kicked/late-session participant reading `/messages` or `/recordings*` → unauthenticated and invalid webhooks get `401 unauthenticated`; guests creating meetings and non-host control/recording-stop/delete calls get `403 permission_denied`; uninvited org admins/owners, cross-org users, and cross-meeting recording IDs get `404 not_found`; deactivated joiners are evicted by webhook; lobby/kicked/late-session users see only sessions where they were admitted (`[]` on list, `404` on download, `activeRecording: null` when rejected) | test |
| E13 | negative | Host calls `create` or `add-people` with an empty array, non-UUID, host's own ID, duplicate ID, deactivated user, unknown ID, or another org's user mixed with valid IDs → server returns `400 invalid_request` (with identical per-index `code: not_found` for unknown, deactivated, and cross-org users) and adds nobody | test |
| E14 | negative | Kicked participant attempts to rejoin or is reported again by LiveKit, or host toggles lobby off, or host targets themselves with `admit`/`deny`/`kick` or denies an `admitted` user → kicked user receives `409 meeting_rejected` even after lobby is turned off until host calls `POST .../admit` (works for calendar meetings too), re-adds them (instant), or ends a scheduled session; host self-`admit`/`deny`/`kick` and denying an `admitted` user return `409 conflict` | test |
| E15 | negative | Participant sends in-meeting chat when meeting is not live or host disabled chat, or retries with `Idempotency-Key` → non-live returns `409 meeting_not_live`, disabled chat returns `409 meeting_chat_disabled` (while the host bypasses `isChatEnabled: false`); retrying with same `Idempotency-Key` + same body replays `201` with no duplicate frame (beaten only by `409 meeting_rejected`, still replaying after `end`), while different body returns `409 conflict` | test |
| E16 | negative | Caller attempts to add people directly to a calendar-managed meeting, or calls meetings-only routes (`PATCH`, `admit`/`deny`/`kick`/`mute`/`mute-all`/`end`/`participants`/`messages`/`recordings*`) on a `kind: "call"` meeting ID, or joins an idle calendar-backed meeting >720 h (30 days) after its last end → add-people on calendar meeting returns `409 meeting_managed_by_calendar`; meetings-only routes on `kind: "call"` return `409 conflict` (after `404`/`403` access checks); expired calendar meetings return `409 meeting_ended` when idle while already-live sessions continue | test |
| E17 | negative | Two requests start recording on the same meeting at once, another meeting holds the global recorder slot, compose queue (`48 GiB`/`8 h`) or org storage is full, or `create_room`/Egress RPC fails mid-flight → same-meeting second start returns `409 recording_already_active`; busy slot returns `503 recording_busy` (`Retry-After: 60`); full queue returns `503 recording_queue_full` (`Retry-After: 300`); full storage returns `409 recording_storage_limit_reached`; failed `create_room` reverts `live -> idle`; ambiguous Egress RPC settles via reconciliation; live meeting stays connected | test |
| E18 | negative | Participant submits `PUT /consent` exceeding 20 revisions/connection or 50 connections/person, withdraws on a non-withdrawable recording, or host deletes an active/processing recording or stops with no active recording → excess `stay` consent returns `409 conflict` while still permitting a final `withdraw`; unsupported withdrawal returns `409 recording_withdrawal_not_supported`; host `stop` with no active recording returns `409 recording_not_active`; host `delete` returns `409` on `starting`/`recording`/`stopping`/`processing` and `204` on `composing`/`ready`/`failed` | test |
| E19 | negative | Host calls `mute` or `mute-all` on an idle or ended meeting → idle returns `409 conflict` and ended returns `409 meeting_ended` | test |
| E20 | negative | Person invited only to one recurring occurrence has that occurrence edited (`all` or reset split) or their last standing invitation removed → their access to the series meeting ends immediately | test |
| E21 | negative | Caller sends blank/>200-char title, `kind: "call"`, empty `PATCH {}`, explicit `null` on `isLocked`/`isLobbyEnabled`/`isChatEnabled`, unknown fields, >4000-char or control-char chat body, >64 KiB body, or non-JSON `Content-Type` → server returns `400 invalid_request`, `413 payload_too_large` (>64 KiB), or `415 unsupported_media_type` (non-JSON) and changes nothing | test |
| E22 | boundary | User in a tenant with 100,000 meetings calls `GET /v1/meetings`, `GET /messages`, or `GET /recordings` (or passes `limit <= 0`, `limit > 100`, malformed/forged cursor, or conflicting `cursor`/`afterSeq`/`beforeSeq`) → `limit <= 0`, invalid cursors, and conflicting cursor params return `400 invalid_request`; `limit > 100` clamps to `100`; hidden sessions never return an empty page with a non-null `nextCursor`; page queries stay bounded without materializing all 100,000 meeting IDs | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E2, E3, E12, E13, E14, E20 |
| Bad input: empty, too long, missing, null | E11, E13, E16, E21, E22 |
| Same moment: twice, or two people at once | E4, E5, E6, E9, E15, E17 |
| Data loss: erased, half done, not undoable | E5, E6, E13, E17, E18 |
| Load: a tenant with 100,000 of these | E7, E8, E17, E18, E22 (100-row roster cap, 60 s empty reap, 12 h max duration, 20/50 consent bounds, 20 s Egress timeout with `503` backpressure, and bounded pagination without 100k ID materialization) |

## Limits

- Max roster rows per meeting: 100 `meeting_participants` rows (1 host + up to 99 invitees, `rejected` included); max 99 IDs per `create`/`add-people` batch (`>=100` returns `400 invalid_request`).
- Join token TTL: 60 seconds; empty-room reap timer: 60 seconds; max live meeting duration: 12 hours (`endReason: max_duration`).
- Calendar-backed past meeting expiry: 30 days (`720 h`) past last end for idle joins.
- Title length: 1 to 200 trimmed characters; chat message body: 1 to 4000 characters (no control chars); JSON request body cap: 64 KiB (`413`).
- List pagination: `limit` 1..=100 (values >100 clamp to 100, `<= 0` returns `400`).
- Recording consent caps: max 20 revisions per connection, max 50 connections per person (`stay` revision `<= 1,000,000`).
- Egress RPC timeout: 20 seconds outside DB transactions; global compose queue cap: 48 GiB / 8 h (`Retry-After: 300`); single-slot busy `Retry-After: 60`.

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
