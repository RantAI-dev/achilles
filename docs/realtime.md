# Realtime socket protocol

The web app keeps one WebSocket to the server for pushed events and presence (W1-6). The frame types
live in `crates/achilles-realtime/src/protocol.rs`, and `crates/achilles-realtime/tests/protocol.rs`
pins their exact JSON. The demo transport in `apps/web/src/demo/` answers the same frames.

## Opening a socket

1. `POST /v1/ws-ticket` with the session cookie and the app's `Origin`. The answer is `201` with
   `{"ticket": "...", "expiresAt": "2026-12-03T08:30:30.000Z"}`. A ticket lives 30 seconds and works
   once. A session holds at most 8 unused tickets; a ninth replaces the oldest.
2. Open `GET /v1/ws` from the same origin. The URL carries no ticket and no token: a `ticket` or
   `token` query parameter is refused with `400`. The `Origin` must be in
   `ACHILLES_WS_ALLOWED_ORIGINS` (default: `ACHILLES_WEB_ORIGIN` plus the CORS origins), or the
   upgrade is refused with `403`. The ticket request in step 1 still passes the usual Origin guard,
   so an origin in that list must also be `ACHILLES_WEB_ORIGIN` or a CORS origin to get a ticket.
3. Send `{"type": "auth", "ticket": "..."}` as the first frame, within 5 seconds.
4. The server answers `{"type": "ready", "userId": "...", "orgId": "..."}`.

Refused upgrades answer with the usual error body. `429 rate_limited` means too many sockets are
waiting for their auth frame; `503 unavailable` means the server is shutting down. Both carry
`Retry-After`.

## Frames

Every frame is one JSON text message with a `type`. Unknown fields are refused.

Client to server:

| Frame | Meaning |
|---|---|
| `{"type": "auth", "ticket": "..."}` | First frame only. |
| `{"type": "ping"}` | Answered with `{"type": "pong"}`. |
| `{"type": "presence.watch", "userIds": ["..."]}` | Replaces the set of users this screen shows. At most 100 distinct ids; `[]` clears it. |

Server to client:

| Frame | Meaning |
|---|---|
| `{"type": "ready", "userId", "orgId"}` | The auth frame was accepted. |
| `{"type": "pong"}` | The answer to `ping`. |
| `{"type": "presence.snapshot", "users": [{"userId", "status"}]}` | The answer to `presence.watch`: the ids you may see, in your order. Ids you may not see, or that do not exist, are left out. `status` is `online` or `offline`. |
| `{"type": "presence.changed", "userId", "status"}` | A watched user's status changed. |
| `{"type": "event", "event": {"id", "type", "occurredAt", "tenantId", "data"}}` | A domain event for you, such as `message.created` (W1-7). |
| `{"type": "resync"}` | Frames were dropped. Refetch over REST and send `presence.watch` again. |
| `{"type": "error", "error": {"code", "message", "requestId"}}` | Sent just before the server closes the socket. |

You may see these users: yourself; unless you are a guest, every active member of your org and every
accepted external contact whose account is active. A user is `online` while they have at least one
ready socket. After their last socket closes they stay `online` for 5 more seconds, so a page reload
does not flicker.

## Close codes

| Code | `error.code` | Why |
|---|---|---|
| 4400 | `invalid_request` | A malformed or unknown frame, a binary frame, a second `auth`, or a bad `presence.watch`. |
| 4401 | `unauthenticated` | No valid `auth` frame in 5 seconds, a bad or used ticket, or the session ended (sign-out, deactivation, password reset, expiry). Get a new ticket and reconnect. |
| 4408 | `timeout` | Nothing arrived from the client for 60 seconds. Browsers answer the server's Ping every 25 seconds on their own. |
| 4429 | `rate_limited` | More than 30 frames in 10 seconds, or more than 10 gateway sockets for one user. |
| 1009 | `payload_too_large` | A text message over 16 KiB. |
| 1013 | `unavailable` | A dependency is down. Reconnect later. |
| 1001 | none | The server is shutting down. Reconnect later. |

Reconnect with backoff after any close, and send `presence.watch` again once `ready` arrives.
