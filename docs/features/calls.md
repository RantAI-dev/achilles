# Ringing calls (in-org and cross-org)

Users place and answer 1:1 and group audio/video ringing calls from DMs, external DMs, group chats, profile cards, and Contacts with floating/expanded video windows and multi-device sync.

- Where: Chat header (`Start audio call`, `Start video call`, `Join call`), Phone Chat Details sheet, Profile Card (`Call`), or Contacts row hover (`Call`); active UI mounts shell-wide in `CallOverlay` and `CallFloatingWindow`/`CallFullView`
- Shortcut: Focus floating call drag handle (`Move call window`) + `ArrowLeft`/`ArrowRight`/`ArrowUp`/`ArrowDown` to snap corners
- Spec: docs/specs/calls.md
- Flow: none yet

## Before you start

- Server running in `api` mode (`VITE_API_MODE=api`) with LiveKit/media plane configured (`calls` capability enabled) and `calls`, `chat`, and `meetings` all routed to the same `api` door.
- Two active users in Org A (plus a guest and an accepted external contact in Org B) and Chromium fake media stream flags for headless tests.

## Must be true

- Starting, answering, navigating with the floating window, and hanging up a DM/group call connects two browsers and writes accurate viewer-aware chat system messages (E1).
- Simultaneous dual DM calls converge onto one live call (`201` + `200`); multi-device accept lets one `clientId` win and stops other devices (`call_already_answered`); accept/cancel/decline/timeout races serialize cleanly (E2, E3, E7).
- Unanswered calls time out at 30 s (`missed` + single `call_missed` notification), empty/unconnected calls reap at 60 s, reconnect within 60 s survives, and page reload restores `rejoinable` without auto-joining media (E4, E5).
- Groups `<= 12` members ring; `>= 13` start `active` with a working `"Join call"` card + header button (E6).
- Auth, non-member `404`, guest start `403` / channel join `200`, archived/dissolved/deactivated/blocked `ext_dm` refusals, and meetings-only `409 conflict` on `kind: "call"` IDs hold strictly (E8, E9, E10, E11, E12, E13, E14, E15).
- Cross-org calls work from Profile Card/Contacts, render remote video tiles even on a cold Chat cache, preserve DND silence on waiting calls, and omit `orgId` from LiveKit JWT metadata (E16, E17, E18).

## Must be fast

- Call start and accept complete within 1 s locally; ring timeout fires within a few seconds of 30 s (E4, E18).

## States to capture

- `IncomingCard` (loud with countdown + Audio only on video), `SilentPill` (DND), `OutgoingCard`, `waiting` busy pill, `connecting` pill, `CallFloatingWindow` (dragged across corners), `CallFullView` (expanded), `rejoinable` pill after reload, `"Answered on another device"` notice, ended summary pill, and chat system messages (`missed`/`declined`/`ended`).

## Traps

- If `calls`, `chat`, and `meetings` are on mixed doors (`api` vs `demo`), `callsAvailable()` hides all call UI.
- Reloaded tabs never auto-join LiveKit (`ownedCallIds` guard) and must click **Rejoin**.
- Known bugs from code audit: large-group (>12) `"Join call"` chat card button is a no-op (`CardMessage.tsx` never calls `calls.accept`); `ProfileCallButton` and `usePersonActions` hardcode `'dm'` breaking external-contact calls; cold Chat cache hides remote cross-org tiles in `CallDock.tsx:167-169`; waiting/promoted calls lose DND `isSilent: true` and play loud ringtone; Call start buttons render for Guests and fail with `403`.
