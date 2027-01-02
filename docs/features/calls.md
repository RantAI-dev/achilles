# Ringing calls (in-org and cross-org)

Users place and answer 1:1 and group audio/video ringing calls from DMs, external DMs, and group chats with floating/expanded video windows and multi-device sync.

- Where: Chat header (`Start audio call`, `Start video call`, `Join call`) and Phone Chat Details sheet; active UI mounts shell-wide in `CallOverlay` and `CallFloatingWindow`/`CallFullView`
- Shortcut: Focus floating call drag handle (`Move call window`) + `ArrowLeft`/`ArrowRight`/`ArrowUp`/`ArrowDown` to snap corners
- Spec: docs/specs/calls.md
- Flow: none yet

## Before you start

- Server running in `api` mode (`VITE_API_MODE=api`) with the media plane configured (`calls` capability enabled) and `calls`, `chat`, and `meetings` all routed to the same `api` door.
- Two active users in Org A (plus a guest and an accepted external contact in Org B) and Chromium fake media stream flags for headless tests.

## Must be true

- Starting, answering, navigating with the floating window, and hanging up a DM/group call connects two browsers and writes accurate viewer-aware chat system messages (E1).
- Simultaneous dual DM calls converge onto one live call (`201` + `200`); on two devices either may win the accept, the still-ringing device shows "Answered on another device" (`call_already_answered`), and accept/cancel/timeout races settle with one winner (E2, E3, E7, E20, E21, E23, E24, E25, E26, E48).
- Unanswered calls time out at 30 s (`missed` + single `call_missed` notification), idle unconnected calls end empty at 60 s, an empty room that reconnects before its reap stays live, and page reload restores `rejoinable` without auto-joining media (E4, E5, E44, E45).
- With 12 active members including the initiator and 11 eligible peers, all 11 ring; with 13 active members or no eligible peer the call starts `active` with a `calls.call` card and `Join call` for eligible members who have not joined (E6, E39).
- Auth, non-member `404`, guest start `403` / channel accept `200`, archived (`409`), dissolved (`404`), inactive-peer (`409`), and blocked/removed `ext_dm` (`403`) refusals, media-join admission refusals, and meetings-only refusals on `kind: "call"` IDs hold (E8, E9, E10, E11, E12, E13, E14, E15, E22, E27, E28, E29, E30, E31, E32, E33, E34, E35, E36, E37, E38, E40, E41, E42, E43, E50, E51, E52).
- Cross-org calls start from the external DM or external group header; when deferred closure runs on a still-disconnected pair it ends the live `ext_dm` call and stops the other member's ring in their group call (E16, E46, E49); cross-org media token metadata has no org id, internal metadata includes it (E19, E47); a media room holds at most 100 participants (E18).

## Must be fast

- No limit set.

## States to capture

- `IncomingCard` (loud with countdown + Audio only on video), `SilentPill` (DND), `OutgoingCard`, `waiting` busy pill, `connecting` pill, `CallFloatingWindow` (dragged across corners), `CallFullView` (expanded), `rejoinable` pill after reload, `"Answered on another device"` notice, ended summary pill, and chat system messages (`missed`/`declined`/`ended`).

## Traps

- If `calls`, `chat`, and `meetings` are on mixed doors (`api` vs `demo`), `callsAvailable()` hides all call UI.
- Reloaded tabs never auto-join media and must click **Rejoin**.
