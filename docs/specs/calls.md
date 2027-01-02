# Spec: Ringing calls (in-org and cross-org)

Feature map: `docs/features/calls.md`

## Problem and user

Users place 1:1 and group audio/video ringing calls from DMs, external DMs, group channels, profile cards, and Contacts, answering or declining across multiple devices with Do Not Disturb silence, ring timeouts, empty-call reaping, and seamless rejoin on reload. Because ringing calls coordinate chat membership, cross-org contact pairs, multi-device `clientId` races, LiveKit room tokens, and background scheduled jobs, edge bugs cause stuck rings, loud ringtones during DND, broken `"Join call"` cards in large groups, invisible cross-org video tiles, or ring-spamming. This spec locks the positive, boundary, and negative rules for live Calls.

## Scope

- Call lifecycle routes (`/v1/calls`, `/v1/calls/active`, `/v1/calls/{id}`, `/accept`, `/decline`, `/cancel`, `/leave`) and LiveKit join via `POST /v1/meetings/{meetingId}/join`.
- In-org DMs, external DMs (`ext_dm`), internal channels, and external groups (ringing groups `<= 12` members vs non-ringing large groups `>= 13` members with `"Join call"` card and `activeCall` banner).
- Multi-device `clientId` answer races, simultaneous dual-call join, DND silent ringing, 30 s ring timeout, 60 s idle/empty reapers, 12 h max duration, and cross-org privacy / block / deactivation teardown.

## Not in scope

- Scheduled/instant meeting host controls, lobby, lock, mute-all, kick, in-meeting chat, and recording (refused with `409 conflict` on `kind: "call"` meeting IDs; covered in `docs/specs/meetings.md`).
- PSTN/SIP phone dialing.

## Decisions

- At most one live call may exist per conversation (`uq_calls_conversation_id_live`); a second caller calling `POST /v1/calls` joins the existing live call (`200 OK`) rather than starting a second one.
- Groups with `<= 12` active members (`MAX_RINGING_GROUP_MEMBERS = 12`) ring callees for `30 s` (`calls.ring_timeout`); groups with `>= 13` active members start `active` without ringing, post a `calls.call` card, and expose a `Join call` banner — clicking the card's `"Join call"` button must call `POST /v1/calls/{id}/accept`.
- Answering on one device (`clientId`) is idempotent for that same `clientId` (`200`) and stops ringing on all other devices (`call.ring_stopped { answeredClientId }`), while a competing `clientId` receives `409 call_already_answered`.
- Cross-org calls (`ext_dm` and external groups) run whenever the media plane is configured (`calls` capability); blocking or removing an external contact immediately ends live `ext_dm` calls (`conversation_closed`, no system message / no missed notification) and stops ringing in external groups. LiveKit JWT metadata carries only `{ meetingId, userId }` (never `orgId`).
- Guests cannot start calls (`403 permission_denied` before body parse, and Start buttons stay hidden in UI), but a guest who is a member of a channel with a live call can accept/join it (`200 OK`).
- Unconnected active calls reap after `60 s` (`calls.idle_timeout`), emptied rooms reap after `60 s` (`meetings.reap`), and live calls cap at `12 h` (`max_duration`).

## Design

- Kind: `existing pattern`: the live `CallButtons`, `CallLayer`, `CallOverlay` (`IncomingCard`/`SilentPill`/`OutgoingCard`/`FloatingStatusPill`), `CallFloatingWindow`, and `CallFullView` in `apps/web/src/modules/calls/` and `apps/web/src/modules/chat/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | User A starts an audio or video call from a DM or channel (`POST /v1/calls`), User B answers (`POST /v1/calls/{id}/accept`) in a second browser, both join LiveKit media, navigate across modules with the floating call window, and hang up (`POST /leave`) → both connect with visible video/audio tiles, floating window persists across routes, and DM hang-up ends the call (`completed`) with a `Call ended · m:ss` system message | verify |
| E2 | positive | Alice and Bob simultaneously call `POST /v1/calls` on the same DM → serialized on `chat_channel_counters`; winner gets `201 Created` (`ringing`), second gets `200 OK` joining the **same `call.id`** (`active`), and Alice transitions to `connecting` | test |
| E3 | positive | Callee with two open devices (`clientA`, `clientB`) calls `POST /v1/calls/{id}/accept` concurrently → `clientA` wins (`200`, `active`), both devices receive `call.ring_stopped { reason: "answered", answeredClientId: clientA }` showing `"Answered on another device"`, repeating `clientA` returns `200`, and `clientB` gets `409 call_already_answered` | test |
| E4 | positive | Unanswered DM call (including to a DND callee with `isSilent: true` hidden from caller) reaches 30 s → `calls.ring_timeout` (idempotent even if fired twice) ends the call once (`endReason: "missed"`), writes 1 `call_missed` system message and 1 `call_missed` notification (no `chat_dm` notification) | test |
| E5 | positive | Active call drops off LiveKit and reconnects within 60 s vs stays empty >60 s, OR tab reloads mid-call → reconnecting within 60 s cancels empty reap (call survives up to 12 h `max_duration`); staying empty >60 s or never joining media within 60 s ends `empty`; reloading a tab restores `rejoinable` via `GET /v1/calls/active` without auto-joining media | verify |
| E6 | boundary | 12-member channel vs 13-member channel starts a call → 12-member channel rings 11 callees (`isRingingGroup: true`, `state: "ringing"`, 30 s timeout); 13-member channel starts `active` without ringing (`isRingingGroup: false`, `ringExpiresAt: null`), posts a `calls.call` card whose `"Join call"` button joins the call via `POST /v1/calls/{id}/accept`, and exposes header `Join call` | verify |
| E7 | boundary | `POST /v1/calls/{id}/accept` races `cancel`, `decline`, or `calls.ring_timeout` → serialized on `chat_channel_counters` + `calls FOR UPDATE`: if cancel/decline/timeout commits first, accept gets `409 call_ended`; if accept commits first, cancel/decline get `409 call_not_ringing` and group timeout marks only remaining ringing users `missed` while call stays `active` | test |
| E8 | boundary | Media plane is unconfigured → `/v1/auth/me` omits `"calls"`, `POST /v1/calls` and `/v1/calls/{id}*` return `503 unavailable` (`Retry-After: 60`), while `GET /v1/calls/active` returns `200 { data: [], nextCursor: null }` and conversations return `activeCall: null` | test |
| E9 | negative | Unauthenticated caller hits any `/v1/calls*` route → returns `401 unauthenticated` | test |
| E10 | negative | Non-member (including org owner/admin or other-org member) calls `GET /v1/calls/{id}`, `POST /v1/calls`, `accept`, `decline`, `cancel`, `leave`, or `GET /v1/meetings/{meetingId}` → returns `404 not_found` and `GET /v1/calls/active` omits the call | test |
| E11 | negative | Guest calls `POST /v1/calls` (even with malformed JSON) vs guest in a channel with a live call calls `POST /v1/calls/{id}/accept` → starting returns `403 permission_denied` before body parse (and UI hides start buttons for guests); accepting in their channel succeeds (`200 OK`) | test |
| E12 | negative | Non-initiator calls `POST /v1/calls/{id}/cancel`, or caller calls `decline` when not `ringing`, or calls `accept`/`decline`/`cancel` on an `ended` call, or calls `POST /v1/meetings/{meetingId}/join` before accepting or after declining → returns `403 permission_denied`, `409 call_not_ringing`, `409 call_ended`, `409 meeting_not_admitted`, or `409 meeting_rejected` (`leave` on ended call stays idempotent `200`) | test |
| E13 | negative | Caller starts a call on an archived group, a dissolved group, a DM/ext_dm with a deactivated peer, or an `ext_dm` where the contact was blocked/removed (including blocked + deactivated) → archived returns `409 conversation_archived`, dissolved returns `404 not_found`, deactivated peer returns `409 conflict`, and blocked/removed `ext_dm` returns `403 permission_denied` (beating `409` when both apply) | test |
| E14 | negative | Caller sends malformed path UUID, unknown JSON field (`deny_unknown_fields`), invalid `mediaKind`, nil `conversationId`/`clientId`, non-empty body on `decline`/`cancel`/`leave`, or >64 KiB body → returns `400 invalid_request`, `413 payload_too_large`, or `415 unsupported_media_type` | test |
| E15 | negative | Caller invokes meetings-only endpoints (`PATCH /meetings/{id}`, `/end`, `/mute-all`, `/participants`, `/admit`, `/kick`, `/messages`, `/recordings*`) with a `kind: "call"` meeting ID, or spoofs `POST /conversations/{id}/cards` with `cardType: "calls.call"` → returns `409 conflict` (or `403` non-host) and rejects spoofed card creation (`400`/`403`) | test |
| E16 | negative | External contact is blocked/removed mid-call, or external contact is called from ProfileCard/Contacts, or callee answers a cross-org call with a cold Chat cache → live `ext_dm` call ends `conversation_closed` (no system message / no missed notification), ProfileCard/Contacts opens `ext_dm` (not same-org `dm`), LiveKit JWT omits `orgId`, and remote participant video tile renders even without a warm Chat cache | verify |
| E17 | negative | User with DND enabled receives a second waiting call while busy or in `rejoinable` state → `isSilent: true` must be preserved on waiting/promoted rings so the loud WebAudio ringtone never plays during DND | test |
| E18 | boundary | Org with 100,000 historical calls or a 500-member channel calls `GET /v1/calls/active`, `GET /v1/meetings`, `POST /v1/calls`, or `accept` → `GET /v1/calls/active` avoids cross-org 2N+1 scans, historical calls do not bloat `GET /v1/meetings` via unbounded `perm.list_objects`, group call joins enforce a participant ceiling, and `POST /v1/calls` cannot be looped indefinitely to ring-spam peers | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E9, E10, E11, E12, E13, E15, E16 |
| Bad input: empty, too long, missing, null | E8, E14 |
| Same moment: twice, or two people at once | E2, E3, E7 |
| Data loss: erased, half done, not undoable | E4, E5, E16, E17 |
| Load: a tenant with 100,000 of these | E6, E18 |

## Limits

- HTTP body limit on `/v1/calls*`: `64 KiB` (`413 payload_too_large`).
- Ring timeout: `30 s` (`calls.ring_timeout`); unconnected active idle timeout: `60 s` (`calls.idle_timeout`); empty room reap: `60 s` (`meetings.reap`); max live duration: `12 h` (`max_duration`).
- Group ringing threshold: `<= 12` active members ring (`MAX_RINGING_GROUP_MEMBERS = 12`); `>= 13` start `active` with `calls.call` card + banner.
- LiveKit join token TTL: `60 s`; max live calls per conversation: `1` (`uq_calls_conversation_id_live`).
- Deactivation follow-up closer delay: `15 s`; scheduled job sweeper poll `2 s` (`100` jobs/wake, `10 s` handler timeout).

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
