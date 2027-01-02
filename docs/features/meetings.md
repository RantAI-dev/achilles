# Meetings

Users start or join instant and scheduled video meetings, share their screen, chat inside the session, use host lobby/lock/mute/kick controls, record with consent, and recover across network reconnects.

- Where: Left sidebar > Meetings (`/meetings`) > New meeting or open a meeting row > Join
- Shortcut: none
- Spec: docs/specs/meetings.md
- Flow: none yet

## Before you start

- Server running in `api` mode (`VITE_API_MODE=api`) with media/LiveKit signaling configured and `meetings`, `meetings.host`, and `meetings.recording` capabilities enabled.
- At least two active users in the same org (one host, one participant), plus one guest and one outsider/other-org user for negative access checks.

## Must be true

- Two browsers join the same meeting, see each other in the roster, share screen, and exchange idempotent in-meeting chat messages (E1, E15).
- Lobby holds new joiners (`meeting_not_admitted`) until admitted; lock blocks new non-host joins (`meeting_locked`) before checking `rejected`/`not_admitted` without dropping current participants (E2, E3).
- Auth and session-scoped access hold: unauthenticated callers and unsigned webhooks get `401`, guests creating meetings and non-host control/recording-stop/delete calls get `403`, uninvited org admins/outsiders/nil UUIDs get `404`, malformed IDs get `400`, deactivated joiners are evicted by webhook, and lobby/kicked/late-session users only see sessions they were admitted to (E11, E12, E14).
- Atomic add-people rejects invalid, duplicate, self, deactivated, unknown, or cross-org IDs with uniform `400 invalid_request` without adding anyone, and enforces the 100-row roster limit on `create`/`add-people` while `admit` reuses existing rows (E7, E13).
- Kicked users stay rejected (`meeting_rejected`, including after lobby off) until host calls `POST .../admit`, re-adds them (instant), or ends a scheduled session; host self-`admit`/`deny`/`kick` returns `409 conflict` (E6, E14).
- Recording shows consent notice, preserves withdrawal across reconnects with stale-`sid` webhook filtering, handles idempotent `stop` and active-vs-ready `delete` (`409`/`204`), and returns `409`/`503` with `Retry-After` on contention without dropping the meeting (E4, E5, E17, E18).
- Ending an instant meeting closes it permanently (`meeting_ended`); ending a scheduled meeting resets lock and admissions while keeping `isChatEnabled`; `mute`/`mute-all` return `409 conflict` (idle) and `409 meeting_ended` (ended); `kind: "call"` IDs return `409 conflict` on meetings-only routes; past calendar meetings expire after 720 h when idle (E6, E10, E16, E19, E21, E22).

## Must be fast

- Joining a meeting and receiving a 60 s join token completes within 2 s locally; Egress RPC calls time out at 20 s outside DB transactions; `GET /v1/meetings` pagination stays bounded at scale (E22).

## States to capture

- Empty `/meetings` list, scheduled vs live meeting list, `MeetingLobby` waiting state, active two-participant room with screen share, locked meeting banner/error, `MeetingParticipantsPanel` with raised hand and host menu, active recording consent notice, reconnecting/reconnected state, and `MeetingPastView` after ending.

## Traps

- Hidden LiveKit recorder participants (`kind: "EGRESS"`, identity `EG_*`) fire join/leave webhooks and must never be counted as human participants or block the 60 s empty-room timer.
- `meeting_occurrence_cancelled` is not returned by the server for cancelled occurrences; the server returns `409 meeting_ended` (`endReason: event_cancelled`), and a live occurrence-only meeting keeps running until the session closes.
- Browser media verification requires fake audio/video capture flags (`--use-fake-device-for-media-stream`, `--use-fake-ui-for-media-stream`) when running headless Chromium.
