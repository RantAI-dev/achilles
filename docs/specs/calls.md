# Spec: Ringing calls (in-org and cross-org)

Feature map: `docs/features/calls.md`

## Problem and user

Users place 1:1 and group audio/video ringing calls from DMs, external DMs, and group channels, answering or declining across multiple devices with Do Not Disturb silence, ring timeouts, and empty-call reaping. Because ringing calls coordinate chat membership, cross-org contact pairs, and multi-device answer races, faults here can leave rings stuck, play ringtones during Do Not Disturb, or fail to connect callers. This spec locks the positive, boundary, and negative rules for live Calls.

## Scope

- Call lifecycle routes (`/v1/calls`, `/v1/calls/active`, `/v1/calls/{id}`, `/accept`, `/decline`, `/cancel`, `/leave`) and media join via `POST /v1/meetings/{meetingId}/join`.
- In-org DMs, external DMs (`ext_dm`), internal channels, and external groups (ringing only with at most 12 active members including the initiator and at least one eligible peer; otherwise non-ringing with `"Join call"` card and `activeCall` banner).
- Multi-device `clientId` answer races, simultaneous dual-call join, DND silent ringing, 30 s ring timeout, 60 s idle/empty reapers, 12 h max duration, and cross-org privacy / block / deactivation teardown.

## Not in scope

- Scheduled/instant meeting host controls, lobby, lock, mute-all, kick, in-meeting chat, and recording (on `kind: "call"` meeting IDs: host controls `409 conflict` for the host and `403 permission_denied` for non-hosts, meeting chat `409 conflict`; covered in `docs/specs/meetings.md`).
- PSTN/SIP phone dialing.

## Decisions

- At most one live call may exist per conversation; a second caller calling `POST /v1/calls` joins the existing live call (`200 OK`) rather than starting a second one.
- Groups ring only when they have at most 12 active members including the initiator and at least one eligible peer; the eligible members are rung for `30 s`. Otherwise groups start `active` without ringing, post a `calls.call` card, and show `Join call` to eligible members who have not joined.
- Answering on one device (`clientId`) is idempotent for that same `clientId` (`200`) and stops ringing on the other still-ringing devices (`call.ring_stopped { answeredClientId }`), while a competing `clientId` receives `409 call_already_answered`.
- Cross-org calls (`ext_dm` and external groups) run whenever the media plane is configured (`calls` capability). Blocking or removing an external contact schedules a deferred closure: when it runs and the pair is still disconnected, the live `ext_dm` call ends (`conversation_closed`, no system message and no missed notification) and, in a group call started by one of the pair, the other member's outstanding ring stops. The media token metadata of a cross-org call is `{ meetingId, userId }` with no org id; internal calls include the org id.
- Guests cannot start calls (`403 permission_denied` before body parse), but a guest who is a member of a channel with a live call can accept/join it (`200 OK`).
- Unconnected active calls reap after `60 s`, emptied rooms reap after `60 s`, and live calls cap at `12 h`.

## Design

- Kind: `existing pattern`: the live `CallButtons`, `CallLayer`, `CallOverlay` (`IncomingCard`/`SilentPill`/`OutgoingCard`/`FloatingStatusPill`), `CallFloatingWindow`, and `CallFullView` in `apps/web/src/modules/calls/` and `apps/web/src/modules/chat/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | User A starts an audio or video call from a DM or channel (`POST /v1/calls`), User B answers (`POST /v1/calls/{id}/accept`) in a second browser, both join the call media, navigate across modules with the floating call window, and hang up (`POST /leave`) → both connect with visible video/audio tiles, the floating window persists across routes, and DM hang-up ends the call (`completed`) with a `Call ended · m:ss` system message | verify |
| E2 | positive | Alice and Bob simultaneously call `POST /v1/calls` on the same DM → one gets `201 Created` (`ringing`), the other gets `200 OK` joining the same `call.id` (`active`), and Alice transitions to `connecting` | test |
| E3 | positive | The same person accepts a call on two devices (`clientA`, `clientB`) at the same moment → either device may win (`200`, `active`); repeating the winning device returns `200`; the other still-ringing device receives `call.ring_stopped` showing "Answered on another device" and its accept returns `409 call_already_answered`; the winning device ignores its own ring-stopped frame | test |
| E4 | positive | Unanswered DM call (including to a DND callee with `isSilent: true` hidden from caller) reaches 30 s → the ring timeout (idempotent even if fired twice) ends the call once (`endReason: "missed"`), writes 1 `call_missed` system message and 1 `call_missed` notification (no `chat_dm` notification) | test |
| E5 | positive | Reload with one joined active call and no incoming ring → the call restores as `rejoinable` via `GET /v1/calls/active` without auto-joining media | verify |
| E6 | boundary | With 12 active members including the initiator and 11 eligible peers → all 11 are rung for up to 30 s (`isRingingGroup: true`, `state: "ringing"`) | verify |
| E7 | boundary | In a ringing DM, accept commits first → the call is `active`; a later initiator cancel or callee decline returns `409 call_not_ringing` | test |
| E8 | boundary | Without a media plane, a call is started or addressed → `503 unavailable` with `Retry-After: 60` | test |
| E9 | negative | Unauthenticated caller hits any `/v1/calls*` route → returns `401 unauthenticated` | test |
| E10 | negative | An authenticated non-guest outside the conversation starts a call or calls an individual call operation → `404 not_found`, and the call is absent from their active list | test |
| E11 | negative | With media configured, a guest starts a call with malformed JSON → `403 permission_denied` | test |
| E12 | negative | A non-initiator cancels a call → `403 permission_denied` | test |
| E13 | negative | Caller starts a call on an archived group → `409 conversation_archived` | test |
| E14 | negative | Accept, decline, cancel, or leave carries an unexpected JSON field, or decline, cancel, or leave carries a JSON body other than `{}` → `400 invalid_request` | test |
| E15 | negative | The call host tries meeting-only host controls (`PATCH /meetings/{id}`, `/end`, `/mute-all`, `/participants`, `/admit`, `/kick`) on the call → `409 conflict` | test |
| E16 | negative | The contact remains removed or blocked when call closure runs → the live external DM call ends `conversation_closed` with no system message and no missed notification | verify |
| E18 | boundary | A call media room already holds 100 participants → the 101st participant cannot join the media room | verify |
| E19 | negative | An external (cross-org) call participant joins media → the media token metadata contains only `meetingId` and `userId` | test |
| E20 | boundary | In a DM call, the callee declines and then accepts → accept returns `409 call_ended` | test |
| E21 | boundary | Two other members are still ringing in a group call → one declines and the other may still answer | test |
| E22 | negative | An authenticated start request over `64 KiB` → `413 payload_too_large` | test |
| E23 | boundary | Cancel or the ring timeout settles first in a ringing DM → a later accept returns `409 call_ended` | test |
| E24 | boundary | Nobody answers a ringing group call → the ring timeout ends it as `missed` | test |
| E25 | boundary | In an already active group call the ring timeout fires → only the remaining ringing members become `missed` and the call stays `active` | test |
| E26 | boundary | The last ringing member declines before anyone answers → the call ends `declined` | test |
| E27 | negative | A joined participant declines the live call → `409 call_not_ringing` | test |
| E28 | negative | Accept, decline, or initiator cancel is called on an `ended` call → `409 call_ended` | test |
| E29 | positive | Leave is called on an `ended` call → `200` | test |
| E30 | negative | A ringing callee joins media before acceptance → `409 meeting_not_admitted` | test |
| E31 | negative | A declined member joins the media of a still-live group call → `409 meeting_rejected` | test |
| E32 | negative | A participant tries to join media after declining a DM call → `409 meeting_ended` | test |
| E33 | negative | Caller starts a call on a dissolved group → `404 not_found` | test |
| E34 | negative | Caller starts a DM call to an inactive peer with an otherwise valid relationship → `409 conflict` | test |
| E35 | negative | Caller starts a call to a blocked or removed external contact, even when that contact is also inactive → `403 permission_denied` | test |
| E36 | negative | A non-host participant tries host-only meeting controls on the call → `403 permission_denied` | test |
| E37 | negative | A participant uses meeting chat on a call → `409 conflict` | test |
| E38 | negative | A member with send access tries to create a `calls.call` card (`POST /conversations/{id}/cards`) → `400 invalid_request` on `/cardType` | test |
| E39 | boundary | With 13 active members, or with no eligible peer in a group → the call starts `active` without ringing, posts a `calls.call` card, and shows `Join call` to an eligible member who has not joined | verify |
| E40 | boundary | Without a media plane, `GET /v1/calls/active` → `200` with empty data and a null cursor | test |
| E41 | boundary | Without a media plane, a session or conversation is read → `/v1/auth/me` omits `calls` and conversations return `activeCall: null` | test |
| E42 | positive | A guest who is a member of a channel accepts its live call → `200` | test |
| E43 | negative | With media configured, a non-guest sends a `text/plain` start request, with or without a body → `415 unsupported_media_type` | test |
| E44 | positive | An unconnected active call is still idle at its 60 s check → it ends `empty` | test |
| E45 | positive | An empty room reconnects before its reap runs → the stale reap leaves the call live | test |
| E46 | negative | Closure runs on a group call started by one of a removed pair → the other member's outstanding ring stops | verify |
| E47 | negative | An internal call participant joins media → the media token metadata also contains `orgId` | test |
| E48 | positive | A member declines again while others still ring → `200` and the call remains open | test |
| E49 | negative | The contact pair reconnects before call closure runs → the old closure leaves the live call alone | test |
| E50 | negative | A removed conversation member tries media join or meeting detail → `404 not_found` | test |
| E51 | negative | A caller uses a recording endpoint on a call's ID → `409 conflict` | test |
| E52 | negative | Caller sends a malformed call ID in the path, or starts a call with an invalid `mediaKind` or a nil `conversationId` or `clientId` → `400 invalid_request` | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E9, E10, E11, E12, E13, E15, E16, E35, E36, E38, E42, E50, E51 |
| Bad input: empty, too long, missing, null | E14, E22, E43, E52 |
| Same moment: twice, or two people at once | E2, E3, E7, E20, E21, E23, E26, E48 |
| Data loss: erased, half done, not undoable | E4, E5, E16, E44, E45, E49 |
| Load: a tenant with 100,000 of these | E6 |

## Limits

- HTTP body limit on `/v1/calls*`: `64 KiB` (`413 payload_too_large`).
- Ring timeout: `30 s`; unconnected active idle timeout: `60 s`; empty room reap: `60 s`; max live duration: `12 h`.
- Group ringing threshold: at most `12` active members including the initiator, with at least one eligible peer, ring; 13 or more active members, or no eligible peer, start `active` with a `calls.call` card and banner. Media room maximum: `100` participants.
- Media join token TTL: `60 s`; max live calls per conversation: `1`.
- Deactivation follow-up closer delay: `15 s`; scheduled job sweeper poll `2 s` (`100` jobs/wake, `10 s` handler timeout).

## Not built yet

Agreed, and not in the product today. The spec tools do not count these rows. Before one is built, it moves to "Examples of done" with a new E id.

| ID | Kind | Example | Will be checked by |
|---|---|---|---|
| P1 | positive | A person clicks `Join call` on an active call card in chat → they join the call | verify |
| P2 | positive | A guest opens a callable channel → start-call buttons are hidden, retaining `Join call` for an active call they have not joined | verify |
| P3 | positive | A second incoming call arrives while Do Not Disturb is on → it stays silent | verify |
| P4 | positive | An external call participant whose profile has not loaded → their video tile is shown with a fallback label | verify |
| P5 | positive | A call is started from an external contact's profile → their external DM opens or is reused and the call starts | verify |
| P6 | positive | With a fixed set of live calls, the active calls and the meeting list are opened → only a bounded number of historical call records is read, independent of call history size | test |
| P7 | negative | Repeated `POST /v1/calls` beyond the agreed rate → refused with `429` and `Retry-After` | test |

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
