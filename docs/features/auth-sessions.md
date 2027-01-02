# Auth and sessions

Users accept an invite, sign in with email and password, reset a forgotten password, keep a cookie-backed session and realtime WebSocket across reloads, and sign out cleanly.

- Where: `/invite/:token` (invite link), `/login` (sign-in screen), `/reset-password/:token` (password reset link), or top-right profile menu > Sign out
- Shortcut: none
- Spec: docs/specs/auth-sessions.md
- Flow: none yet

## Before you start

- Server running in `api` mode (`VITE_API_MODE=api`) with `ACHILLES_ENV=development` and seeded fixtures (`achilles-server seed-dev`) or bootstrapped org (`achilles-server bootstrap`).
- One pending invite link (from bootstrap or Admin > Users > Invite) and one active user account for sign-in, WebSocket, and deactivation checks.

## Must be true

- Accepting a valid invite with a 12–128 scalar password sets the cookie, activates the account, and lands in the workspace; bad syntax, expired, deactivated, or reused tokens return `400` on `/token` (E1, E6, E14, E15).
- Sign-in accepts trimmed/NFKC/mixed-case emails, returns identical `401` for wrong password, unknown email, invited, deactivated, or membership-less accounts, and enforces `Origin` guards (`403 permission_denied`) on writes (E2, E10, E11, E12).
- Safe redirect ignores external, protocol-relative, control-char, or auth-route `?next=` values and falls back to `/` (E13).
- Fixed 15-minute rate limits enforce 10 failures per normalized email, 30 failures per resolved IP across login and token-use endpoints (ignoring untrusted `X-Forwarded-For`), and 3 invite resends per target user without breaking the previous link on refusal (E7, E8, E17, E20).
- Logout, password reset (`POST /v1/auth/password-resets/confirm` -> `204` + `/login?reset=1`), session expiry/idle timeout, and admin deactivation immediately revoke HTTP sessions and disconnect live WebSockets (E3, E4, E9, E16, E18).
- Unsent local editor text prompts a confirmation dialog before sign-out discards it, and `ACHILLES_COOKIE_SECURE` defaults to `true` while bad TTL/idle config refuses to boot (E19, E21).

## Must be fast

- Login, `/v1/auth/me`, and logout complete within 1 s locally; `last_seen` updates write to the database at most once per 60 s per session.

## States to capture

- Empty `/login` form, validation error on bad credentials (`401`), lockout error (`429`), expired/invalid `/invite/:token` error, `/login?reset=1` after password reset, active session workspace landing, sign-out confirmation with unsent text, and redirected `/login?next=...` after deactivation or logout.

## Traps

- In `demo` mode (`VITE_API_MODE=demo`), auth screens are bypassed by fixture identity; always verify auth flows against Door 2 (`VITE_API_MODE=api`) with a real server.
- `ACHILLES_COOKIE_SECURE` defaults to `true`; local HTTP without HTTPS must explicitly set `ACHILLES_COOKIE_SECURE=false` or browsers drop the `Secure` session cookie on non-localhost origins.
- Sending an `achilles_session` cookie without an `Origin` header on `POST /v1/auth/logout` returns `403 permission_denied` before logout's `204` handler runs.
