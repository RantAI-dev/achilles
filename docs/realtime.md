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
| 4429 | `rate_limited` | More than 30 frames in 10 seconds, or more than 10 gateway sockets for one user. Document sockets have their own per-person limit of 32 (below). |
| 1009 | `payload_too_large` | A text message over 16 KiB. |
| 1013 | `unavailable` | A dependency is down. Reconnect later. |
| 1001 | none | The server is shutting down. Reconnect later. |

Reconnect with backoff after any close, and send `presence.watch` again once `ready` arrives.

## Document socket

Each collaborative document has its own socket at `/v1/crdt/{assetId}/ws`, alongside the gateway
socket above. It speaks binary frames: `[u8 tag][payload]`, every integer a Yjs varuint. Text is
only the auth frame. The largest frame is `ACHILLES_CRDT_MAX_FRAME_BYTES` (default 1048576, range
65536 to 16777216); a longer message closes the socket with `1009`.

A Sheet and a Slides deck use this socket too; their document rules are in [sheets.md](sheets.md)
and [slides.md](slides.md).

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
close; `0x07` COMMENTS `[JSON {"threadId","change"}]` when a comment thread changed, `change` being
`created`, `updated` or `deleted`; `0x08` ROLE `[role byte]` when your own role changed while the
socket stays open. Ignore a tag you do not know.

ROLE follows a recheck that finds a raised role, or a commenter lowered to viewer. Take the role over
in place and keep the socket, the document and the queue. It is not sent when the role is the same,
and an editor who is lowered gets a `4403` close instead. A ROLE still queued when that close comes
is dropped, so the lowering wins. A client that ignores ROLE keeps the role of its SYNC until it joins
again. The role is only for the screen: the server judges every UPDATE by the role the room holds.

COMMENTS goes only to members whose role is commenter or editor, as the room holds it after its
last recheck, so a commenter just lowered to viewer may still get one. It holds no comment text:
fetch the thread over HTTP ([doc-comments.md](doc-comments.md)), which refuses anyone without the
role. It is a hint: the server drops it when the document has no open room or the member's queue is
full, and another server process never hears of it. Refetch when you rejoin and on focus.

After SYNC, send every queued update ([Sending your own edits](#sending-your-own-edits)) from the front in order, as its original bytes and never as a
merged diff, and hold the server's SYNC diff and any UPDATE frames that arrive meanwhile until those
queued updates are acknowledged. Only then apply the held diff and waiting updates in order and go
live. New edits typed while draining go to the end of the queue and do not extend the wait. Applying
the server's diff first lets Yjs's format clean-up emit a delete for offline clocks the server does
not have, which the server refuses with `4400`.

Close codes:

| Code | Why | Client rule |
|---|---|---|
| 4400 | A malformed or out-of-order frame, or an update the document rules refuse. | Do not reconnect automatically or resend queued updates. Move the queue to a recovery copy compared against a fresh `GET .../state` into a new document, show the fresh copy read-only, and rejoin only when the person chooses to continue editing. |
| 4401 | A missing or malformed auth frame; a missing, expired, used, or wrongly scoped ticket; or a revoked session. | Stop reconnecting and keep the local document and queue. Check `GET /v1/auth/me` to tell a signed-out session from a refused connection, and rejoin only when the person retries. |
| 4403 | You lost view access, you may not write (a viewer's or commenter's UPDATE), or the asset has no handler. | Move queued updates to a recovery copy and read `GET .../state` into a new document. Show it read-only without reconnecting (or drop the document and stop if `GET .../state` answers `403` or `404`). |
| 4408 | Auth or HELLO did not arrive in time, or the socket went idle. | Reconnect. |
| 4409 | The generation is not the document's, or the SYNC did not fit. `ERROR` says `conflict`, or `state_refetch` when the SYNC itself did not fit. | Fetch `GET .../state`. If its generation matches the one you sent, keep the local document and queue without applying the fetched state yet, rejoin with the fetched state's vector in HELLO, send the queued updates in order first after SYNC, and then apply the fetched state and SYNC diff (waiting before retrying a second `state_refetch` in a row). If it is another generation, move queued updates to a recovery copy compared against the fetched state, load the fetched state into a new document, and rejoin with the new generation. |
| 4413 | Applying the update costs more than the server spends on one document update. `ERROR` says `update_too_costly`. Nothing of it is stored. | Treat it like `4400`: stop reconnecting, move the queue to a recovery copy, reload `GET .../state` into a new document read-only, and rejoin only when the person continues editing. |
| 4429 | Too many sockets or frames, or too many frames refused with `4400` or `4413` on this asset. | Back off, then reconnect. |
| 1009 | A message longer than `ACHILLES_CRDT_MAX_FRAME_BYTES`, or an update past a size limit. | Treat it like `4400`: stop reconnecting, move the queue to a recovery copy, reload `GET .../state` into a new document read-only, and rejoin only when the person continues editing. |
| 1013 | A dependency is down, the room did not open, or your update waited 30 seconds to be applied ([Applying updates](#applying-updates)). | Reconnect later and send the queued updates again. |
| 1001 | The server is shutting down. | Reconnect later. |

### Applying updates

The server applies the updates of one person one at a time, over all their documents, tabs and
devices. A few updates are costly to apply, and the server applies only so many of those at once,
over all people. Documents with waiting updates take turns. An ordinary edit never waits for that.
Awareness never waits at all.

An update that has waited 30 seconds, for your turn or for the server to be free, closes the socket
with `1013`. While one of your updates waits, another tab or device of yours can be closed with
`1013` as well, if one of its updates waits too. Nothing acknowledged is lost. An update without an
`ACK` may have been stored, and sending it again is harmless: reconnect and send the queue again, in
order.

While updates of yours wait, the server may stop reading the socket, once 32 frames or 4 MiB are
queued on it. It does not close it for that, and reads on as the queue drains.

The web client stops after five closes in a row with the same first update waiting. It keeps the
queue, tells the person, and goes on when they retry. So a long queue built up offline gets through
as long as each update in it is acknowledged within five tries.

When a permission is deleted, the server rechecks the affected document sockets within about
a second: each server process tails the `permission.revoked` outbox rows the delete wrote and
closes the members who lost view access, or dropped below editor, with `4403` after an `ERROR`
frame. Members who keep their access stay connected. At boot the tailer rechecks every live
room once, covering sockets accepted while it starts. If an access check cannot answer, that
recheck stays owed and is retried on the next poll, about a second later, until it does. The
periodic revalidation remains as a backstop.

A raise deletes no permission, so it writes no such row. After a direct grant is created or changed,
the process that served the request hands that document to its tailer, which rechecks its sockets
within about a second. A grant to a person or a guest covers that person's sockets on the document,
and a grant to a group or a conversation covers every socket on it. It reaches one document per
request. A grant saved with the role it already had asks for nothing. A role that comes from a
folder, a Space, a team, a department or a share link, or a change served by another server process,
waits for the periodic revalidation, once a minute.

The same rows also frame the affected people on their gateway socket (`permission.revoked`,
or `asset.trashed` when a file is trashed, which deletes no tuple), and the web re-reads its
open file and closes it on a refusal. Two limits are worth knowing. The event bus lives in one
server process, so with two processes a hint reaches only people connected to the one that
sends it. And an older server that claims one of the new rows before an upgrade marks it
failed, so a hint can be lost during a rollback. In both cases nothing is exposed: the server
refuses every read and write from the moment of the commit, and the file closes at the next
return, reconnect or refused download. The document-socket tailer reads the rows whatever
their delivery mode or status, so its recheck still happens.

Viewers and commenters join and sync but their UPDATEs close with `4403`; nobody receives an
uncommitted update. Presence is per document socket: awareness you send reaches the other
members under your session's identity, and a member who leaves (or clears with an empty payload)
reaches you with `state: null`.

### Sending your own edits

The server bounds the cost of one document update, so a client sends its edits as it made them.
It keeps one queue of the edits that have no ACK yet.

- Every update the document produces that did not come from the server goes into the queue, in the
  order the document produced it: typing, undo, redo, updates that only delete, and updates another
  tab of the same person handed over.
- An entry leaves the queue on its ACK, or when a close code above moves the queue to a recovery copy.
- Send each entry alone. Never join entries into one update, and never send one difference from the
  server's state vector in their place.
- The server does no format clean-up. A client cleans up its own document, and what that deletes is
  an edit like any other, so it goes into the queue.
- An update larger than a frame cannot be sent: do as for `1009`.
- A client that meets a `44xx` code it does not know never sends the same update again.

## Load check, 2026-12-19

Measured with `scripts/crdt-load.ts`: real document sockets (ticket, state, auth, HELLO, SYNC),
small text edits at a steady rate, ACK and first-peer-arrival latency per edit, and a convergence
check at the end of each step. This section lives here rather than in the staging runbook because
the limits it ends at are protocol constants defined above; the runbook stays procedure.

On staging (4 CPUs, about 8 GiB RAM; the server idles at 124 MiB and never restarted), with the
loader on another machine in the same network: the first
step as planned, 10 documents with 5 editors each, opened only 24 sockets and refused 26. The
binding limit is per person: 12 document sockets (`max_document_sockets_per_user`), answered
after the auth frame with an `ERROR` frame (`rate_limited`) and close `4429`, before HELLO or
room admission. Two staging accounts therefore cap at 24 sockets, so the larger socket steps
were not run there. Held for 3 minutes at that ceiling (4,157 edits, two documents at
10 edits/s): ACK p50 5 ms, p95 6 ms; peer arrival p95 6 ms; every member converged; server
memory 129 to 145 MiB, CPU peak sampled 9%, load average at most 1.1, `/ready` always ok.

With the same 24 sockets spread one per document (12 documents per account) and then moved
window by window through all 401 documents created for the check: 401 joins, 0 refusals, ACK
p95 between 7 and 40 ms per window (median about 9 ms). Server memory rose from 177 MiB to a
255 MiB plateau while rooms cycled and was still about 256 to 282 MiB afterwards; it did not
return to the 124 MiB baseline within the observed window. That is retained process memory
after rooms close, not live rooms. One document grown to 2.0 MB of text with 5 editors
(2,913 ACKed edits in 67 s): ACK p50 4 ms, p95 42 ms; peer p95 5 ms; memory plateau 177 MiB.
Revocation with 12 sockets per account: removing the second account from the Space closed all
12 of its sockets with `4403` within 540 to 545 ms, while the owner's 12 stayed open and an
edit was still ACKed. No `warn` or `error` log lines appeared during the runs. All 401
documents were trashed and permanently deleted by id and verified gone; the Space itself has
no delete route (`DELETE` answers 405) and remains, empty.

The socket ladder was then run in a local container, not on staging: the staging server image
of the day in a container capped at 4 CPUs and 3 GiB (staging's CPU count), its own PostgreSQL
and storage, and 90 seeded accounts holding at most 12 sockets each, so the per-person cap
never binds. Three minutes per step, same stop rules, memory stop at 2.5 GiB:

| Documents x editors | Sockets | Memory max | ACK p50 | ACK p95 |
| --- | --- | --- | --- | --- |
| 10 x 5 | 50 | 239 MiB | 3 ms | 4 ms |
| 50 x 5 | 250 | 392 MiB | 6 ms | 12 ms |
| 100 x 5 | 500 | 494 MiB | 15 ms | 37 ms |
| 200 x 5 | 1000 | 696 MiB | 56 ms | 90 ms |
| 400 x 2 | 800 | 811 MiB | 59 ms | 121 ms |

All steps ran one after another in the same server process, which keeps memory after rooms close,
so "Memory max" is the highest value so far and not the cost of that step.

No stop rule fired: no refusals, no unexpected closes, every document converged, `/ready` ok,
and memory stayed far under 2.5 GiB. The process limits were not reached either: peak rooms
400 of `max_rooms` 1000, and the byte budget below was nowhere near binding for documents of
about 20 KB. Latency is the first pressure the ladder does show, rising with socket count. The
loader ran on the same machine and its own delay was not measured, so these latencies include it
and the server alone is at least this fast. CPU peaks sampled 92 to 95% in `docker stats`, where
100% is one CPU, so about one of the four, at every step including the smallest: brief peaks
around sign-ins and joins, not steady edit load.

Within one step memory grew by about 0.2 MiB per socket (213 MiB for 1000 sockets, 179 MiB for
800). The whole process at the top, divided by its open sockets, is about 1 MiB per socket, which
is the safe figure to plan with. For scale against the server's own estimate
(`crates/achilles-collab/src/config.rs`: `byte_cap` 1 GiB counted at `memory_multiple` 8, one
organization at most `org_share_percent` 50, i.e. 64 MiB of document bytes per organization): the
byte estimate binds only for large documents, while `max_rooms` binds first for many small ones.
Per person the limits are 32 document sockets and 10 gateway sockets; per process they are 1000
rooms, 1000 pre-auth sockets (64 per IP, answered 429 at upgrade), and per-socket frame and byte
rates (60 frames/s burst 120, 2 MiB/s).

After this check the per-person document limit was raised from 12 to 32 (W4-54). What that costs
is not bounded by the room cap: about 1 MiB per socket is only the planning figure from the ladder
above (the whole process at its top divided by its open sockets; within one step the growth was
about 0.2 MiB per socket), and `max_rooms` caps distinct open documents, not sockets. A person
joining a document that is already open takes no room place but still takes a socket, and every
socket has its own outbound queue of up to 4 MiB (`outbound_queue_bytes`) on top of the room's
memory, so the process total grows with people times sockets however many rooms there are. The
room cap binds first for many small, newly opened documents: at 1000 rooms, opening a document
that is not open yet is refused with close `1013` (`unavailable`), while joining a document whose
room is already open still works, and rooms already open keep working. A room with no members
keeps its place for the 5-second grace period before it closes, so places in use can briefly count
rooms nobody is in: someone who closes 32 documents and opens others at once can hold more than
32 places for those seconds. The room count also has a per-organization share,
`max_rooms_per_org` 500 of the 1000 (the same half as the byte share above, and clamped to
`max_rooms` when set above it): one organization can hold at most 500 open rooms, so at least 500
places always remain for other organizations, however many small documents it opens. Past its
share, an organization's new documents answer `1013` until one of its rooms closes and its grace
ends; a document whose room is already open still joins, and other organizations still open rooms
up to their own share while places remain under the 1000-room process cap: two organizations
holding 500 rooms each fill that cap, so a third organization's new documents answer `1013` from
the process cap until a room closes. `max_rooms` stays 1000 for staging: in the ladder, 1000
sockets stayed far under the memory stop and latency, not memory, was the first pressure. The
per-IP pre-auth limit rose from 20 to 64 at the same time, so one person opening 32 documents at
once (for example a restored browser session) is not answered `429` at the upgrade before any of
them authenticates; the pre-auth place frees as soon as the socket authenticates.

Not measured: the pre-auth 429 admission refusal (joins were paced; the observed refusal is
the post-auth 4429 above, and some clients surface it only as close 1006 with the
`rate_limited` error frame); memory returning to the OS after rooms close (only the retained
plateau above was observed); more than one server process; reconnects (the loader opens each
socket once, and none closed unexpectedly); and how long the document store itself takes. The
grow step's ACK p95 of 42 ms is not that: the server sends peers the update before the ACK, and
peers had it within 5 ms (p95), so the rest arose after the store, on the network or in the loader.
