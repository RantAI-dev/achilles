# Spec: Auth and sessions

Feature map: `docs/features/auth-sessions.md`

## Problem and user

Every person using Achilles (org owner, admin, member, or guest) signs in through invite acceptance, email/password login, or password reset, and stays signed in via cookie-backed sessions and realtime WebSockets. Bugs at the edges of authentication — leaked account existence, stale HTTP sessions or live WebSockets after deactivation or password reset, open redirects on `?next=`, spoofed `X-Forwarded-For` lockouts, unthrottled argon2id hashing, or broken CSRF origin checks — cause account takeover, cross-tenant leaks, or denial of service. This spec pins the positive, boundary, and negative rules for the live authentication and session lifecycle so automated tests and browser verification flows cover every edge.

## Scope

- Invite acceptance (`/invite/:token` and `POST /v1/auth/invites/accept`) setting an initial password and optional `displayName`, activating the user, and signing them in once.
- Invite resend (`POST /v1/admin/users/:id/resend-invite`) with role and multi-org checks, invalidation of older links, and rate limiting.
- Email/password sign-in (`/login` and `POST /v1/auth/login`), session read (`GET /v1/auth/me`), and sign-out (`POST /v1/auth/logout`).
- Password reset confirmation (`/reset-password/:token` and `POST /v1/auth/password-resets/confirm`) revoking all existing HTTP sessions and WebSockets.
- Session TTL, idle timeout, account deactivation enforcement (HTTP + WebSocket), Origin/CORS guards, trusted-proxy client IP resolution, fail-fast boot config validation, and safe post-login redirect (`?next=`).
- Client-side sign-out guard when unsent local editor text exists.

## Not in scope

- Open self-signup (`ACHILLES_AUTH_SIGNUP_MODE=open`) and email verification delivery (refused at boot until email delivery ships).
- SSO / OIDC / SAML or MFA / passkeys.
- API key management beyond the generic `401 unauthenticated` contract.

## Decisions

- Passwords require 12 to 128 Unicode scalar values inclusive (`MIN_PASSWORD_CHARS = 12`, `MAX_PASSWORD_CHARS = 128` via Rust `.chars().count()`), because shorter passwords fail policy and unbounded lengths invite hashing DoS.
- Wrong password, unknown email, `invited`, `deactivated`, and membership-less accounts all return identical `401 unauthenticated` responses with constant-time dummy argon2id work on `POST /v1/auth/login` (skipping hashing above 1024 bytes and skipping DB queries on >254-byte or control-char emails), because differing codes or timings leak account state.
- Session cookies are host-only, `HttpOnly`, `SameSite=Lax`, and `Secure` by default (`ACHILLES_COOKIE_SECURE` defaults to `true` when unset). Invalid `ACHILLES_SESSION_TTL_SECONDS` or `ACHILLES_SESSION_IDLE_TIMEOUT_SECONDS` (zero, negative, non-integer, `< 300`, `> 7776000`, or `idle > TTL`) refuse to boot rather than clamping or falling back.
- Any non-GET/HEAD/OPTIONS request carrying `Origin: null`, multiple `Origin` headers, or an `Origin` outside `ACHILLES_WEB_ORIGIN` and `ACHILLES_CORS_ALLOWED_ORIGINS` (ASCII-lowercased), OR any write carrying an `achilles_session` cookie (even expired, revoked, or malformed) with no `Origin` header returns `403 permission_denied`; cookieless writes with no `Origin` header proceed so CLI and contract clients work.
- Rate limits use fixed 15-minute (`900 s`) windows with atomic pre-count before argon2id, `Retry-After` (`1..=900`), normalized email keys (`trim` + NFKC + lowercase), and `ACHILLES_TRUSTED_PROXIES` right-to-left `X-Forwarded-For` IP resolution (canonicalizing `::ffff:a.b.c.d` to IPv4). Blocked attempts do not extend the window; valid login clears the email bucket and refunds only its 1 IP slot.
- Invite tokens live 7 days (`604800 s`), password reset tokens live 1 hour (`3600 s`), and `last_seen` updates throttle to 60 s (`FOR NO KEY UPDATE SKIP LOCKED`); periodic WebSocket session re-checks do not refresh `last_seen_at`.

## Design

- Kind: `existing pattern`: the live `/login`, `/invite/:token`, `/reset-password/:token`, and `SessionGate` screens in `apps/web/src/auth/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | Invited user opens `/invite/:token`, enters a 12-scalar password (with optional valid `displayName`), and submits to `POST /v1/auth/invites/accept` → server sets a host-only `HttpOnly` `SameSite=Lax` cookie, marks user active, and browser lands in the workspace | verify |
| E2 | positive | Active user signs in on `/login` with email containing leading/trailing spaces and uppercase letters → email is trimmed, NFKC-normalized, and lowercased, session cookie is set, and `GET /v1/auth/me` returns user, org, and capabilities | test |
| E3 | positive | Signed-in user clicks Sign out (`POST /v1/auth/logout`) while holding an open WebSocket → server revokes the session, immediately disconnects that session's sockets, clears the cookie, replaying the old cookie returns `401 unauthenticated`, and browser redirects to `/login` | verify |
| E4 | positive | User submits a valid token and 12–128 scalar password to `POST /v1/auth/password-resets/confirm` → server updates `password_hash`, revokes every HTTP session and disconnects every WebSocket for that user, returns `204 No Content` with a clearing `Set-Cookie` (`Max-Age=0`), and UI navigates to `/login?reset=1` | test |
| E5 | positive | Org owner resends an invite for a pending member (`POST /v1/admin/users/:id/resend-invite`) → returns `204`, issues a fresh link, invalidates every earlier invite link, writes an audit entry, and keeps status `invited` | test |
| E6 | boundary | User submits a password of 11 or 129 Unicode scalar values, or an invalid `displayName` (blank, >200 scalars, or control chars) on invite acceptance or password reset → server returns `400 invalid_request` on `/password` or `/displayName` and keeps the token usable for a valid retry; 12 and 128 scalar passwords and null/omitted `displayName` succeed | test |
| E7 | boundary | Nine failed logins for a normalized email (including case/NFKC variants) still allow the tenth attempt with the right password (clearing the email counter and refunding its 1 IP slot) → ten failed logins in a fixed 15-minute (`900 s`) window (including concurrent bursts counted atomically before argon2id) lock that email with `429 rate_limited` and `Retry-After` (`1..=900`) even from a new IP without extending the window; thirty failures from one IP lock only that IP | test |
| E8 | boundary | Admin resends an invite three times within the fixed 15-minute window → all three return `204`; the fourth returns `429 rate_limited` with `Retry-After`, writes no audit entry, and leaves the third invite link valid | test |
| E9 | boundary | Session reaches `ACHILLES_SESSION_IDLE_TIMEOUT_SECONDS` or `ACHILLES_SESSION_TTL_SECONDS` (with WebSocket periodic re-checks not refreshing `last_seen_at`) → `GET /v1/auth/me` returns `401 unauthenticated`, open WebSockets disconnect, and `SessionGate` redirects to `/login?next=<encoded>` | test |
| E10 | negative | Caller submits a wrong password, unknown email, `invited` account, `deactivated` account, or membership-less account to `POST /v1/auth/login` → all return identical `401 unauthenticated` responses (with dummy argon2id work, skipping hashing above 1024 bytes and skipping DB on >254-byte or control-char emails) | test |
| E11 | negative | Caller sends a >16 KiB body, non-JSON `Content-Type`, malformed JSON, unknown JSON field, or missing/null email or password to `POST /v1/auth/login` → server returns `413 payload_too_large` (>16 KiB), `415 unsupported_media_type` (non-JSON `Content-Type`), or `400 invalid_request` (malformed/unknown/missing/null) and creates no session | test |
| E12 | negative | Request sends `Origin: null`, duplicate `Origin` headers, or a foreign `Origin` on any write, OR sends an `achilles_session` cookie (even expired, revoked, or malformed) on any write with no `Origin` header → server returns `403 permission_denied` (taking precedence over logout `204`) and changes no state; cookieless writes with no `Origin` proceed | test |
| E13 | negative | Unauthenticated visitor opens `/login?next=//evil.com`, `/login?next=/\evil.com`, `/login?next=/%09/evil.com`, `/login?next=/login`, `/login?next=/invite/x`, or `/login?next=/reset-password/x` and signs in → `safeNextPath` discards the unsafe target and redirects to `/` | test |
| E14 | negative | Caller submits a syntactically invalid (not 43 unpadded base64url chars), expired, unknown, already-used, or post-issuance deactivated-user/deactivated-org invite or password-reset token → server returns `400 invalid_request` on `/token` (rejecting bad syntax before argon2id hashing), sets no cookie, and creates no session | test |
| E15 | negative | Two concurrent requests submit the same valid invite or reset token, or `resend-invite` races with `accept_invite` on the same invited user → exactly one token use succeeds and the second returns `400 invalid_request` on `/token` (never `409`); `resend-invite` and `accept_invite` serialize without deadlock so either accept wins and resend returns `409 invite_not_pending` (no audit) or resend wins and the old token returns `400 invalid_request` on `/token` | test |
| E16 | negative | Admin deactivates a signed-in user while their session cookie and WebSocket are active → the user's org WebSockets disconnect immediately, their next API call returns `401 unauthenticated`, and any open browser tab is signed out on next auth check | verify |
| E17 | negative | Unauthorized or invalid caller hits `POST /v1/admin/users/:id/resend-invite` → unauthenticated returns `401 unauthenticated`, malformed non-UUID `:id` returns `400 invalid_request`, unknown or other-org user returns `404 not_found`, member/guest caller or admin targeting owner/admin or multi-org user returns `403 permission_denied`, and active/deactivated/self target returns `409 invite_not_pending`, always leaving any pending invite link intact | test |
| E18 | negative | Cookieless caller (or a valid-Origin caller with an already-revoked cookie) calls `POST /v1/auth/logout` → server returns `204` and clears the cookie without error | test |
| E19 | negative | Signed-in user with unsent local text clicks Sign out → UI warns before discarding unsent text; cancelling keeps the session and text, confirming completes logout and clears legacy local editor text across user switches | test |
| E20 | negative | Unauthenticated attacker floods `POST /v1/auth/invites/accept` or `POST /v1/auth/password-resets/confirm` from one IP, or spoofs `X-Forwarded-For` from an untrusted peer → token-use failures share the 30/IP/15-minute bucket (`429 rate_limited` + `Retry-After`), untrusted `X-Forwarded-For` is ignored in favor of canonical TCP peer IP, and trusted proxies are resolved right-to-left skipping trusted CIDRs | test |
| E21 | negative | Server boots with `ACHILLES_COOKIE_SECURE` unset vs invalid `ACHILLES_SESSION_TTL_SECONDS` or `ACHILLES_SESSION_IDLE_TIMEOUT_SECONDS` (zero, negative, non-integer, out of range, or `idle > TTL`) → unset `ACHILLES_COOKIE_SECURE` defaults to `true`, while invalid TTL/idle config refuses to boot with a config error | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E10, E12, E13, E14, E16, E17 |
| Bad input: empty, too long, missing, null | E6, E11, E13, E14, E21 |
| Same moment: twice, or two people at once | E7, E15, E18 |
| Data loss: erased, half done, not undoable | E4, E6, E17, E19 |
| Load: a tenant with 100,000 of these | E7, E8, E11, E20 (unique index lookups on `token_hash`, 60 s `last_seen` throttling, 16 KiB / 1024 B body/password caps, bounded 100k-key in-memory rate limiter, and shared 30/IP token-use throttle prevent DB and argon2id CPU amplification) |

## Limits

- Password length: 12 to 128 Unicode scalar values inclusive (Rust `.chars().count()`); login skips argon2id above 1024 bytes and skips DB on >254-byte or control-char emails.
- Request body limit on auth JSON endpoints: 16 KiB (`413 payload_too_large`).
- Optional `displayName` on invite acceptance: 1 to 200 Unicode scalar values after trimming, no control characters.
- Token format and lifetime: 43 unpadded base64url chars; invite 7 days (`604800 s`), password reset 1 hour (`3600 s`).
- Session TTL: default 7 days (`604800 s`, range 300 s to 90 days); idle timeout: default 3 days (`259200 s`, range 300 s to 90 days, `<= TTL`); invalid values refuse to boot.
- Cookie security: `ACHILLES_COOKIE_SECURE` defaults to `true` when unset.
- Rate limits (fixed 15-minute / `900 s` window, `Retry-After: 1..=900`): 10 failed logins per normalized email; 30 failed login/token-use attempts per resolved client IP; 3 invite resends per target user.
- `last_seen` write throttle: at most once per 60 seconds per session.

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
