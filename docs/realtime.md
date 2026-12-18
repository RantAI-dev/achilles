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
| 4429 | `rate_limited` | More than 30 frames in 10 seconds, or more than 10 sockets for one user. |
| 1009 | `payload_too_large` | A text message over 16 KiB. |
| 1013 | `unavailable` | A dependency is down. Reconnect later. |
| 1001 | none | The server is shutting down. Reconnect later. |

Reconnect with backoff after any close, and send `presence.watch` again once `ready` arrives.

## Document socket

Each collaborative document has its own socket at `/v1/crdt/{assetId}/ws`, alongside the gateway
socket above. It speaks binary frames: `[u8 tag][payload]`, every integer a Yjs varuint. Text is
only the auth frame. The largest frame is `ACHILLES_CRDT_MAX_FRAME_BYTES` (default 1048576, range
65536 to 16777216); a longer message closes the socket with `1009`.

Opening one:

1. `POST /v1/crdt/{assetId}/ws-ticket` with the session cookie and the app's `Origin`, like
   `POST /v1/ws-ticket`. The answer is `201` with `{"ticket": "...", "expiresAt": "..."}`. The
   ticket is single-use, lives 30 seconds, and is scoped to this one asset: it opens no other
   socket, and a gateway ticket opens no document socket. A caller with no view access, a missing
   or foreign asset, a trashed asset, or an asset of a kind with no handler all answer the same
   `404 not_found`.
2. Read the state with `GET /v1/crdt/{assetId}/state` (the same `404` rule). It answers `200` with
   `Cache-Control: no-store`, content type `application/octet-stream`, and one Yjs v1 update of
   the whole document. The `Achilles-Crdt-Generation` header carries the generation that update
   was read at; a CORS client reads it because the server exposes that header. Keep the generation
   with the update: the socket's HELLO and UPDATE frames name it.
3. Open `GET /v1/crdt/{assetId}/ws` from an origin in `ACHILLES_WS_ALLOWED_ORIGINS`. The upgrade
   checks are the gateway socket's, in the same order: a `ticket` or `token` query parameter is
   `400`, a disallowed `Origin` is `403`, a non-upgrade request is `400`, and admission refusals
   are `429` or `503` with `Retry-After`. No ticket or asset check runs before the upgrade.
4. Send `{"type": "auth", "ticket": "..."}` as the first frame, within 10 seconds, then a HELLO
   frame within 10 more seconds.

Frames, client to server: `0x01` HELLO `[generation][state vector v1]`; `0x03` UPDATE
`[generation][update v1]`; `0x05` AWARENESS `[JSON object]` (an empty payload clears your state).

Frames, server to client: `0x02` SYNC `[generation][role byte][varuint length][server state
vector][diff]`, where the role byte is `0` viewer, `1` commenter or `2` editor; `0x03` UPDATE
`[generation][update v1]` for another member's committed edit; `0x04` ACK `[generation][seq]`
for your own, after the commit; `0x05` AWARENESS `[JSON]` with the sender's `connId`, `userId`,
`displayName` and `role` from its session (never from its payload) and its `state`, which is
`null` when it leaves or clears; `0x06` ERROR `[JSON {"code"}]`, sent just before every `44xx`
close.

After SYNC, send your own missing diff first — the update from the server's state vector to
yours — and only then apply the server's diff and go live. Applying the server's diff first lets
Yjs's format clean-up emit a delete for offline clocks the server does not have, which the server
refuses with `4400`.

Close codes:

| Code | Why | Client rule |
|---|---|---|
| 4400 | A malformed or out-of-order frame, or an update the document rules refuse. | Discard the local document and reload it from `GET .../state`. |
| 4401 | A missing or malformed auth frame; a missing, expired, used, or wrongly scoped ticket; or a revoked session. | Get a new ticket and reconnect. |
| 4403 | You lost view access, you may not write (a viewer's or commenter's UPDATE), or the asset has no handler. | Reconnect read-only if you can still view it, or stop. |
| 4408 | Auth or HELLO did not arrive in time, or the socket went idle. | Reconnect. |
| 4409 | The generation is not the document's, or the SYNC did not fit. `ERROR` says `conflict`, or `state_refetch` when the SYNC itself did not fit. | Fetch the state again. If its generation is the one you sent, merge it into your document, rejoin, and send your missing diff first after SYNC. If it is another generation, discard your local document, reload from the fetched state, and rejoin with the new generation. |
| 4429 | Too many sockets or frames, or too many refused frames on this asset. | Back off, then reconnect. |
| 1009 | A message longer than `ACHILLES_CRDT_MAX_FRAME_BYTES`. | Send smaller updates. |
| 1013 | A dependency is down, or the room did not open. | Reconnect later. |
| 1001 | The server is shutting down. | Reconnect later. |

When a permission is deleted, the server rechecks the affected document sockets within about
a second: each server process tails the `permission.revoked` outbox rows the delete wrote and
closes the members who lost view access, or dropped below editor, with `4403` after an `ERROR`
frame. Members who keep their access stay connected. At boot the tailer rechecks every live
room once, covering sockets accepted while it starts. If an access check cannot answer, that
recheck stays owed and is retried on the next poll, about a second later, until it does. The
periodic revalidation remains as a backstop.

Viewers and commenters join and sync but their UPDATEs close with `4403`; nobody receives an
uncommitted update. Presence is per document socket: awareness you send reaches the other
members under your session's identity, and a member who leaves (or clears with an empty payload)
reaches you with `state: null`.
