# Spec: Meetings

Feature map: `docs/features/meetings.md`

## Problem and user

Teams run instant and scheduled video meetings with screen sharing, lobby/host controls, in-meeting chat, raised hands, and optional recording. Meetings have been the highest-churn problem area in Achilles because real-time signaling, media reconnection, recurring calendar invitations, host evictions, session-scoped history, and recording consent interact concurrently. This spec locks the positive, boundary, and negative rules for live meetings so automated tests and multi-browser verification flows catch regressions before merge.

## Scope

- Instant and scheduled meetings (`/meetings` and `/v1/meetings/*`): create, list, get, patch, join token, roster sync, screen share, raise hand, and reactions.
- Host controls: lobby admit/reject, lock/unlock, mute one / mute all, add people, kick, and end meeting (instant vs scheduled, live vs idle).
- In-meeting chat per live session (`POST/GET /v1/meetings/{id}/messages`) with `Idempotency-Key` and session-scoped visibility.
- Recurring calendar-backed meeting access (per-occurrence invitations, cancellations, series edits, and 30-day past expiry).
- Meeting recording lifecycle: start, stop, delete, recording consent notice and consent answers, capacity/storage errors, and session-scoped library access.
- Signed media-server webhooks (`/internal/webhooks/livekit`) and network drop/reconnect resync.

## Not in scope

- AI minutes and live transcription (planned for a later wave).
- Breakout rooms, virtual backgrounds, co-viewing, and `.ics` calendar import/export.
- Ringing 1:1 / group Calls from Chat DMs (their own routes; this spec only pins that meetings-only endpoints refuse `kind: "call"` IDs with `409 conflict`, after the `404`/`403` access checks).

## Decisions

- Maximum roster size is 100 `meeting_participants` rows (1 host + up to 99 invitees, including `waiting` and `rejected` rows). Adding a new person past 100 rows with `add-people` returns `409 meeting_participant_limit_reached`; `create` and `add-people` batches of 100 or more invitee IDs return `400 invalid_request` before that cap can apply. `admit` and re-adding a `rejected` user reuse their existing row and never hit the 100-row cap.
- Adding people with any unknown, deactivated, or cross-org UUID returns `400 invalid_request` with the exact same per-index error (`code: not_found`) and adds nobody, preventing cross-tenant user enumeration. Malformed non-UUID path IDs return `400 invalid_request`; nil or unknown valid UUIDs return `404 not_found`.
- Join eligibility evaluates in this order: `ended -> series_ended -> locked -> rejected -> not_admitted`, so a locked meeting never mutates `pending -> waiting`. Locking refuses new non-host joins (`409 meeting_locked`) without evicting current participants.
- Kicked participants are disconnected and marked `rejected` (`409 meeting_rejected` until cleared). A host can re-admit a kicked user mid-session via `POST .../admit` (`rejected -> admitted`, working on calendar-managed meetings too) or via `add-people` on any meeting not managed by the calendar (with the lobby on, a re-added person returns as `pending` and still needs to be admitted); ending a scheduled meeting resets all non-host admissions (including `rejected`) and lock while keeping `isChatEnabled`. Turning lobby off admits `pending`/`waiting` only and leaves `rejected` users rejected.
- Hidden recorder participants sent by the media server are ignored by join/leave reports so they never appear in the human roster or block the 60 s empty-room timer. A participant reported with hidden permission alone, a recorder kind, or an identity beginning `EG_` does not count toward room occupancy. Late leave reports for an old connection after a reconnect are ignored.
- Chat history and recordings are session-scoped: a rejected participant sees no sessions, even ones they attended; waiting and late-session invitees who are not rejected see only sessions in which they were admitted.
- Recording concurrency uses an installation-wide single active recording slot (`503 recording_busy`, `Retry-After: 60`) and, for the built-in recorder, a global compose queue (stored logs reach `48 GiB` or waiting composition reaches `8 h`, `503 recording_queue_full`, `Retry-After: 300`).

## Design

- Kind: `existing pattern`: the live Meetings sidebar section, `/meetings` list, `MeetingLayer`, `MeetingLobby`, `HostMenu`, `MeetingParticipantsPanel`, `MeetingControlBar`, and `MeetingPastView` in `apps/web/src/modules/meetings/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | Host creates an instant meeting, adds a same-org member or guest, and both join in two browsers → both see each other in the roster, can toggle mic/camera, share screen, and send in-meeting chat messages | verify |
| E23 | positive | Participant in a live meeting picks a reaction → the other participants see that reaction on the sender | verify |
| E2 | positive | With lobby enabled, a newly invited participant tries to join → join token is refused with `409 meeting_not_admitted` while they wait in `MeetingLobby`; once the host admits them, joining succeeds | verify |
| E3 | positive | Host locks a live meeting → current participants remain connected, any new non-host join receives `409 meeting_locked` (evaluated before `rejected`/`not_admitted` without moving `pending -> waiting`), the host can still join, and unlocking lets non-hosts join again | test |
| E4 | positive | Host starts recording, a participant sees the consent notice, and the host stops recording → when the recording becomes `ready`, participants who still have access to that session receive the ready notification; a second `stop` while stopping returns `200` unchanged | verify |
| E5 | positive | Connected participant with a raised hand or an unanswered recording notice drops network and reconnects (with a late leave report for the old connection arriving) → room reconnects, ignores the late report, and resyncs raised hands, roster, and the recording notice without losing them | verify |
| E6 | positive | Host ends a scheduled meeting session vs an instant meeting → ending a live scheduled meeting closes the session, stops any active recording (`meeting_ended`), and resets lock and all non-host admissions (including `rejected`) while keeping `isChatEnabled`, unless its calendar event was cancelled while live, in which case it ends permanently; ending an idle scheduled meeting is a `200` no-op; ending an idle or live instant meeting closes it permanently (`endReason: host_ended`, re-join returns `409 meeting_ended`) and a second end is a `200` no-op | test |
| E7 | boundary | Meeting has 100 `meeting_participants` rows (host + 99 invitees, including waiting/rejected) and host adds a new user vs re-adds a rejected user vs admits a waiting user → adding any new user fails atomically with `409 meeting_participant_limit_reached`; re-adding a rejected user or admitting a waiting user reuses their existing row and succeeds (`200`); `create`/`add-people` batches of >=100 IDs fail with `400 invalid_request` | test |
| E8 | boundary | Last human participant leaves or is kicked → the empty room reaps after 60 s (instant -> `ended/empty`, scheduled -> `idle` unless its calendar event was cancelled while live, then it ends permanently); hidden recorder participants do not count as connected, including a participant reported with hidden permission alone, a recorder kind, or an identity beginning `EG_` | test |
| E24 | boundary | A meeting runs continuously for 12 h → an instant meeting ends with `endReason: max_duration`; a scheduled meeting returns to `idle` with `endReason: null`, unless its calendar event was cancelled while live, then it ends permanently | test |
| E9 | boundary | Host re-adds an `admitted`, `pending`, or `waiting` person to a non-calendar meeting → returns `200` with unchanged roster, emits no duplicate audit row, no duplicate notification, and no `meeting.roster_changed` frame | test |
| E10 | boundary | Single occurrence of a recurring calendar meeting is cancelled or reset while idle vs while live → standing attendees can still join other series occurrences; an occurrence-only meeting ends permanently if idle (`endReason: event_cancelled`, join returns `409 meeting_ended`), while a live occurrence-only meeting keeps running until the session closes and then ends permanently | test |
| E25 | boundary | A calendar meeting is turned off (its conference link is removed), idle or live → it ends at once with `endReason: host_ended`, everyone is disconnected, and join returns `409 meeting_ended` | test |
| E11 | negative | Caller passes a malformed non-UUID path ID vs a nil UUID (`00000000-0000-0000-0000-000000000000`) or unknown valid UUID to any meeting route such as `/kick` or `/join` → malformed non-UUID returns `400 invalid_request`; nil or unknown valid UUID returns `404 not_found`, never `500 internal` | test |
| E12 | negative | Unauthenticated caller, a correctly typed in-limit media-server webhook with missing or invalid authentication, guest creating a meeting, non-host calling host/stop/delete actions, uninvited org admin/owner, cross-org user, or cross-meeting recording ID → unauthenticated callers and webhooks get `401 unauthenticated`; guests creating meetings and non-host control/recording-stop/delete calls get `403 permission_denied`; uninvited org admins/owners, cross-org users, and cross-meeting recording IDs get `404 not_found` | test |
| E29 | negative | A verified media-server webhook carries an invalid event payload → `400 invalid_request` | test |
| E26 | negative | A rejected participant reads `/messages` or `/recordings*` → empty message and recording lists, `activeRecording: null`, and `404` on download, even for a session they attended | test |
| E30 | negative | A waiting or late-session invitee who is not rejected reads `/messages` or `/recordings*` → only sessions where they were admitted are readable (held sessions listed; other sessions empty, with `404` on download) | test |
| E27 | negative | A deactivated participant joins the room with a token issued before deactivation → the join is removed from the room and never counts as connected | test |
| E13 | negative | Host calls `create` with an empty invitee array → the meeting is created with the host only; host calls `add-people` with an empty array, or calls `create`/`add-people` with a non-UUID, the host's own ID, a duplicate ID, a deactivated user, an unknown ID, or another org's user mixed with valid IDs → server returns `400 invalid_request` (with identical per-index `code: not_found` for unknown, deactivated, and cross-org users) and adds nobody | test |
| E14 | negative | In an unlocked live meeting, a kicked participant attempts to rejoin, or host toggles lobby off, or host targets themselves with `admit`/`deny`/`kick` or denies an `admitted` user → kicked user receives `409 meeting_rejected` even after lobby is turned off until host calls `POST .../admit` (works for calendar meetings too), re-adds them with `add-people` on any meeting not managed by the calendar (with the lobby on they return as `pending`), or ends a scheduled session; host self-`admit`/`deny`/`kick` and denying an `admitted` user return `409 conflict` | test |
| E31 | negative | The media server reports a new connection for a rejected participant in a live meeting → the connection is removed from the room | test |
| E15 | negative | Participant sends in-meeting chat → an ended meeting returns `409 meeting_ended`; an idle meeting returns `409 meeting_not_live`; a participant the host has not admitted returns `409 meeting_not_admitted`; a live admitted participant when the host disabled chat returns `409 meeting_chat_disabled` (the host is exempt from the last two checks); retrying with the same `Idempotency-Key` and same body replays `201` with no duplicate frame (beaten only by `409 meeting_rejected`, still replaying after the meeting ends), while a different body returns `409 conflict` | test |
| E39 | negative | A message send starts in one live session, and a new session opens before the send commits → `409 meeting_not_live`, and no message appears in the new session | test |
| E16 | negative | Caller attempts to add people directly to a calendar-managed meeting, or calls meetings-only routes (`PATCH`, `admit`/`deny`/`kick`/`mute`/`mute-all`/`end`/`participants`/`messages`/`recordings*`) on a `kind: "call"` meeting ID, or joins an idle calendar-backed meeting 720 h or more (30 days) after its last end → add-people on calendar meeting returns `409 meeting_managed_by_calendar`; meetings-only routes on `kind: "call"` return `409 conflict` (after `404`/`403` access checks); expired calendar meetings return `409 meeting_ended` when idle while already-live sessions continue | test |
| E17 | negative | Two requests start recording on the same meeting at once, another meeting holds the global recorder slot, or a recorder command's answer is lost → same-meeting second start returns `409 recording_already_active`; another meeting occupying the slot returns `503 recording_busy` with `Retry-After: 60`; a lost recorder answer settles to a definite recording state and the live meeting stays connected | test |
| E37 | negative | A built-in recorder start is attempted while stored logs are at least `48 GiB` or composition waiting time is at least `8 h` → `503 recording_queue_full` with `Retry-After: 300` | test |
| E38 | negative | A recording start is attempted while the org recording storage quota is full → `409 recording_storage_limit_reached` | test |
| E28 | negative | First participant joins an idle meeting and the media server cannot create the room → the join fails and the meeting returns to `idle` | test |
| E18 | negative | During recording, a participant submits a 21st `stay` answer on one connection, or a `stay` from a 51st connection → `409 conflict` | test |
| E33 | negative | After the limits in E18 are reached, during open built-in capture a participant whose newest answer is `stay` submits a newer `withdraw` → the withdrawal is still accepted | test |
| E40 | negative | A participant resends an older `stay` revision for the same connection → the newest answer is returned unchanged | test |
| E34 | negative | A participant submits a `withdraw` answer on a media-server recording → `409 recording_withdrawal_not_supported` | test |
| E35 | negative | Host calls `stop` when the recording is no longer being captured (shown as `processing`, `ready`, or `failed`) → `409 recording_not_active` | test |
| E36 | negative | Host deletes a recording → `204` when `isDeletable` is true; `409` while starting, recording, or stopping, or while processing with `isDeletable: false` | test |
| E19 | negative | Host calls `mute` or `mute-all` on an idle or ended meeting → idle returns `409 conflict` and ended returns `409 meeting_ended` | test |
| E20 | negative | A series edit or occurrence reset removes the person's last invitation to the series meeting → they lose access once the roster change takes effect | test |
| E21 | negative | Caller sends blank/>200-char title, `kind: "call"`, empty `PATCH {}`, explicit `null` on `isLocked`/`isLobbyEnabled`/`isChatEnabled`, unknown fields, chat body over 4000 chars or with control characters other than a line break or tab (checked after trimming), >64 KiB body, or non-JSON `Content-Type` → server returns `400 invalid_request`, `413 payload_too_large` (>64 KiB), or `415 unsupported_media_type` (non-JSON) and changes nothing | test |
| E22 | boundary | User calls `GET /v1/meetings`, `GET /messages`, or `GET /recordings` → `limit <= 0` returns `400 invalid_request`; `limit > 100` clamps to `100`; a malformed cursor, an unsupported cursor version, or an invalid meeting timestamp in a cursor returns `400 invalid_request`; hidden sessions never return an empty page with a non-null `nextCursor`; each call returns one page of results | test |
| E32 | boundary | User calls `GET /messages` with conflicting `cursor` and `afterSeq`/`beforeSeq` parameters → `400 invalid_request` | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E2, E3, E12, E13, E14, E20, E26, E27, E30 |
| Bad input: empty, too long, missing, null | E11, E13, E16, E21, E22, E29, E32 |
| Same moment: twice, or two people at once | E4, E5, E6, E9, E15, E17, E31, E39 |
| Data loss: erased, half done, not undoable | E5, E6, E13, E17, E33, E36 |
| Load: a tenant with 100,000 of these | E7, E8, E17, E18, E22, E24, E37, E38 (100-row roster cap, 60 s empty reap, 12 h max duration, 20/50 consent bounds, 20 s to start a recording and 5 s for other recorder commands, and page limits) |

## Limits

- Max roster rows per meeting: 100 `meeting_participants` rows (1 host + up to 99 invitees, `rejected` included); max 99 IDs per `create`/`add-people` batch (`>=100` returns `400 invalid_request`); `create` accepts 0 invitees, `add-people` requires at least 1.
- Join token TTL: 60 seconds; empty-room reap timer: 60 seconds; max live meeting duration: 12 hours (an instant meeting ends with `endReason: max_duration`; a scheduled meeting returns to `idle` with `endReason: null`, unless its calendar event was cancelled while live).
- Calendar-backed past meeting expiry: 30 days (`720 h`) past last end for idle joins.
- Title length: 1 to 200 trimmed characters; chat message body: 1 to 4000 characters after trimming (control characters other than a line break or tab return `400 invalid_request`); JSON request body cap: 64 KiB (`413`).
- List pagination: `limit` 1..=100 (values >100 clamp to 100, `<= 0` returns `400`).
- Recording consent caps: a `stay` is refused with `409` on the 21st answer on one connection or from a 51st connection (`stay` revision `<= 1,000,000`); a newer `withdraw` after a `stay` is still accepted while built-in capture is open.
- Recorder timeouts: 20 seconds to start a recording; 5 seconds for other recorder commands; global compose queue cap for the built-in recorder: 48 GiB of stored logs or 8 h awaiting composition (`Retry-After: 300`); single-slot busy `Retry-After: 60`.
- A recording still running past 4 h 5 min is stopped with `max_duration`. A finished recording file must be nonempty and at most 4 GiB to pass size verification. Org recording storage quota default 50 GiB.

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
