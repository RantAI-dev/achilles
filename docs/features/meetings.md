# Meetings

Users start or join instant and scheduled video meetings, share their screen, chat inside the session, use host lobby/lock/mute/kick controls, record with consent, and recover across network reconnects.

- Where: Left sidebar > Meetings (`/meetings`) > **New Meeting** or open a meeting row > **Join meeting**
- Shortcut: none
- Spec: docs/specs/meetings.md
- Flow: none yet

## Before you start

- Server running in `api` mode (`VITE_API_MODE=api`) with media-server signaling configured and `meetings`, `meetings.host`, and `meetings.recording` capabilities enabled.
- At least two active users in the same org (one host, one participant), plus one guest and one outsider/other-org user for negative access checks.

## Must be true

- Two browsers join the same meeting, see each other in the roster, share screen, send reactions, and exchange idempotent in-meeting chat messages (E1, E15, E23). A first join that cannot create the room at the media server leaves the meeting `idle` (E28).
- Lobby holds new joiners (`meeting_not_admitted`) until admitted; lock blocks new non-host joins (`meeting_locked`) before checking `rejected`/`not_admitted` without dropping current participants (E2, E3).
- Auth and session-scoped access hold: unauthenticated callers and webhooks with missing or invalid authentication get `401`, a verified webhook with an invalid payload gets `400`, guests creating meetings and non-host control/recording-stop/delete calls get `403`, uninvited org admins/outsiders/nil UUIDs get `404`, malformed IDs get `400`, a deactivated joiner is removed from the room, a rejected participant sees no sessions even ones they attended, and waiting or late-session invitees see only sessions they were admitted to (E11, E12, E14, E26, E27, E29, E30).
- `create` accepts an empty invitee list; add-people rejects invalid, duplicate, self, deactivated, unknown, or cross-org IDs with uniform `400 invalid_request` without adding anyone. The 100-row roster limit is enforced on `add-people` for a new person (`409`); batches of 100 or more IDs return `400` first, and `admit` reuses existing rows (E7, E13).
- In an unlocked live meeting, kicked users stay rejected (`meeting_rejected`, including after lobby off) until host calls `POST .../admit` (also on calendar meetings), re-adds them with `add-people` on a meeting not managed by the calendar (with the lobby on they return as `pending`), or ends a scheduled session; a new connection reported for a rejected participant is removed; host self-`admit`/`deny`/`kick` returns `409 conflict` (E6, E14, E31).
- Recording shows the consent notice, keeps an unanswered notice across reconnects (late leave reports for the old connection are ignored), handles idempotent `stop` and `delete` by `isDeletable` (`409`/`204`), and returns `409` on same-meeting contention and `503` with `Retry-After` when the recorder slot or built-in compose queue is full, without dropping the meeting (E4, E5, E17, E33, E36, E37).
- Ending an instant meeting closes it permanently (`meeting_ended`); ending a scheduled meeting resets lock and admissions while keeping `isChatEnabled`, unless its calendar event was cancelled while live, then it ends permanently; turning a calendar meeting off ends it at once, idle or live (`host_ended`); `mute`/`mute-all` return `409 conflict` (idle) and `409 meeting_ended` (ended); `kind: "call"` IDs return `409 conflict` on meetings-only routes, after the `404`/`403` access checks; past calendar meetings expire at 720 h or more when idle (E6, E10, E16, E19, E24, E25).
- Re-adding someone already on the roster changes nothing; a person whose last invitation is removed loses access; bad fields, bodies, and conflicting page parameters are refused; a message sent across a session change is not saved in the new session (E9, E20, E21, E32, E39).
- Recording consent caps, an older resent answer, withdrawal on a media-server recording, stopping a finished recording, and a full storage quota give their documented answers (E18, E34, E35, E38, E40).

## Must be fast

- No limit set for joining a meeting or receiving a 60 s join token; starting a recording allows 20 s and other recorder commands allow 5 s; `GET /v1/meetings` returns one page at a time with `limit` at most 100 (E22).

## States to capture

- Empty `/meetings` list, scheduled vs live meeting list, `MeetingLobby` waiting state, active two-participant room with screen share, locked meeting banner/error, `MeetingParticipantsPanel` with raised hand and host menu, active recording consent notice, reconnecting/reconnected state, and `MeetingPastView` after ending.

## Traps

- Hidden recorder participants sent by the media server (`kind: "EGRESS"`, identity `EG_*`) fire join/leave reports and must never be counted as human participants or block the 60 s empty-room timer; a participant reported with hidden permission alone, a recorder kind, or an `EG_` identity alone also does not count (E8).
- `meeting_occurrence_cancelled` is not returned by the server for cancelled occurrences; the server returns `409 meeting_ended` (`endReason: event_cancelled`), and a live occurrence-only meeting keeps running until the session closes.
- Browser media verification requires fake audio/video capture flags (`--use-fake-device-for-media-stream`, `--use-fake-ui-for-media-stream`) when running headless Chromium.
