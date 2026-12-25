# The media server

`achilles-media` is a process of its own that carries the audio, the video and the signalling of
meetings. It speaks LiveKit's protocol, so the web app talks to it with `livekit-client`, and the API
server with the same client and the same webhook endpoint it uses for LiveKit. Nothing in
our deployments starts it yet: meetings run on LiveKit until the switch is described in
`docs/cutover.md`.

It keeps rooms in memory and has no database. A restart ends the connections, and clients join
again by themselves.

## Settings

The process reads environment variables. An empty one counts as absent. When one is missing or wrong
the process does not start, and it says which one without its value.

| Variable | Default | What it is |
|---|---|---|
| `ACHILLES_LIVEKIT_API_KEY` | required | The key id. The same value as for the API server, which signs the join tokens. |
| `ACHILLES_LIVEKIT_API_SECRET` | required | The secret for that key, at least 32 bytes. The same value as for the API server. |
| `ACHILLES_MEDIA_NODE_IP` | required | New. The IP address at which clients reach the two media ports. Behind 1:1 NAT it is the outer address. An IPv6 address needs an IPv6 address in `ACHILLES_HOST` as well. |
| `ACHILLES_MEDIA_INTERNAL_IP` | empty | New. A second IP address at which the same two media ports are reached, for clients in the same container network that cannot use the outer address. It is offered after `ACHILLES_MEDIA_NODE_IP`. Both are IPv4 or both are IPv6, and so is `ACHILLES_HOST`. Every client is told this address. Empty, or the same address as `ACHILLES_MEDIA_NODE_IP`, offers one address only. |
| `ACHILLES_MEDIA_SIGNAL_PORT` | `7880` | New. TCP port of the signalling WebSocket and the health routes. |
| `ACHILLES_MEDIA_TCP_PORT` | `7881` | New. TCP port for media, for networks that drop UDP. Clients must reach it under the same number. |
| `ACHILLES_MEDIA_UDP_PORT` | `7882` | New. UDP port for media, one for all clients. Clients must reach it under the same number. |
| `ACHILLES_MEDIA_WEBHOOK_URL` | empty | New. Where the API server hears what happens in the rooms: its address followed by `/internal/webhooks/livekit`. It has to be `http` or `https` and holds no user name or password. Empty tells nobody, and then a meeting stays open in the product until a host ends it or 12 hours have passed. |
| `ACHILLES_HOST` | `0.0.0.0` | The IP address all three ports are bound to. |
| `ACHILLES_TRUSTED_PROXIES` | empty | Comma-separated IP addresses or CIDRs whose `X-Forwarded-For` names the client. Without it every client behind the reverse proxy counts as one address and shares its limit. The same happens when a proxy in the list sends no `X-Forwarded-For`: everybody behind it counts as one client. |
| `LOG_LEVEL` | `info` | `trace`, `debug`, `info`, `warn` or `error`. Libraries, the engine among them, log warnings at most. |

The default ports are LiveKit's.

## Routes

| Route | What it does |
|---|---|
| `GET /rtc`, `GET /rtc/v1` | Checks the token, joins, and becomes the signalling WebSocket. The token is in `access_token` or in the `Authorization` header. |
| `GET /rtc/validate`, `GET /rtc/v1/validate` | The same checks without joining. A browser cannot see why a WebSocket was refused, so the client asks here. |
| `POST /twirp/livekit.RoomService/<method>` | LiveKit's server API, for the API server and not for clients. See "Server API". |
| `GET /healthz`, `GET /health` | `200` while the process answers. |
| `GET /readyz`, `GET /ready` | `200` when the engine answers. `503` when it does not, and during a shutdown. |

The signalling routes answer in plain text, as LiveKit's do. They are not part of our API, so
`docs/conventions.md` does not apply to their errors. The status decides what the client does:

| Status | When | What the client does |
|---|---|---|
| `400` | The request cannot be read, or something in it is over a limit. | Tries again, then gives up. |
| `401` | The token is missing, wrong, expired, withdrawn or valid for too long, names another room, or has no usable room or identity. | Gives up at once. |
| `429` | Too many connections from one address. | Tries again. |
| `503` | The server is full, busy or going away, or the room is full. | Tries again. |

A page of any origin may read the answers of the two `validate` routes, a refusal included, as with
LiveKit. No other route allows that.

There is never a `404` on these routes. The client takes it for a server without `/rtc/v1`.

## Server API

The methods are `CreateRoom`, `DeleteRoom`, `ListRooms`, `ListParticipants`, `GetParticipant`,
`RemoveParticipant`, `MutePublishedTrack`, `UpdateParticipant` and `SendData`. A request is JSON or
protobuf, as its `Content-Type` says, and so is the answer.

The token is read from the `Authorization` header only. `CreateRoom` and `DeleteRoom` need the
right `roomCreate`, `ListRooms` needs `roomList`, and the others need `roomAdmin` for the room the
token names. A token that lets somebody join opens none of them, whatever else it grants. The right
is checked before the request is read.

Every path under `/twirp`, and a `POST` to any path the server does not have, is answered like an
unknown method. So a wrong base address is a `401` or a `501`, and never a `404`.

An error is `{"code": ..., "msg": ...}`, as Twirp writes it:

| Status and code | When |
|---|---|
| `400` `malformed` | The request cannot be read, or its content type is another one. |
| `400` `invalid_argument` | Something in it is missing or over a limit. |
| `401` `unauthenticated` | The token is missing, wrong or expired, or lacks the right. |
| `404` `not_found` | The room, the person or the track is not there. Nothing else answers with it, because the API server takes it as done when it wanted them gone. `ListParticipants` answers `200` with an empty list for a room that is not there, as LiveKit does. |
| `412` `failed_precondition` | A muted track would be switched on again from outside. |
| `501` `unimplemented` | Every other method, all of `livekit.Egress` among them, and a `CreateRoom` that asks for a recording or for agents. Nothing records yet, and a recording that is asked for fails. |
| `503` `unavailable` | The engine is busy, or the server is going away. `Retry-After` says when to come back. Asking again is safe, but data from `SendData` can then arrive twice. |

A call does not need one of the places for clients, so a host can remove somebody from a full
server. A connection carries one call. See "Places" for a server on which every place is taken.

After `DeleteRoom` no token from before opens a room of that name again, also when `CreateRoom` opens
it anew. A token the API server signs later does.

## Webhooks

With `ACHILLES_MEDIA_WEBHOOK_URL` set, the server sends one `POST` for each event: `room_started`,
`room_finished`, `participant_joined`, `participant_left`, `participant_connection_aborted`,
`track_published` and `track_unpublished`. The body is LiveKit's JSON with the content type
`application/webhook+json`. The `Authorization` header is a token signed with the same key as
everything else. It holds the SHA-256 of the body and is valid for a minute.

**Order.** The events of one room arrive in order, one at a time. Rooms do not wait for each other.
At most 32 requests are under way at once.

**Tries.** An event is sent until the API server answers with a `2xx`. The answers `401`, `403`, `404`,
`408`, `425`, `429` and `5xx`, no answer within 10 seconds, and a failed connection lead to another
try. The pause is one second at first and doubles up to a minute. `Retry-After` can make it longer,
up to five minutes. After 12 hours the event is given up, because by then the API server has ended
the meeting by itself. Any other answer drops the event at once. A redirect is one of those: it is
not followed. An event keeps its `id` over all tries and each try is signed anew, so the API server
can pass over an event it has already seen.

**When the API server cannot be reached,** meetings go on, and so do joins with a token that is still
valid. The events wait in memory, at most 1,000 and 4 MiB for one room, and 20,000 and 64 MiB in
total. Past a limit the server drops what matters least, the oldest first: tracks and starts of
rooms, then people who came or went, and the ends of rooms last. It logs how many were dropped. A
restart of the media server loses the events that still wait.

**When the engine loses events** because they were not read in time, the server asks the engine which
rooms and people are there and compares that with what it has sent. It then sends the missing
`participant_joined`, `participant_left` and `room_finished`, with the time at which it noticed. Track
events are not made good, and nobody hears of a person who came and went in between.

What is missing at the very end is counted too: the last thing the engine reports is how many of its
events were not read, and without such a report the list is complete. The log has the number.

## Tokens

The API server signs a join token that lives for a minute. The media server sends the client a
fresh one right after the join, every 100 seconds, and whenever the engine reports a change of
rights or details. A fresh token lives for five minutes and says what the engine says about the
person at that moment, so it never grants more than they have. It has the start time of the token
they joined with, so a decision counts for both in the same way.

The server remembers for six hours and one minute who was removed, which rooms were deleted and
whose rights were changed, and compares each join with it. A removed person needs a new token from
the API server. A token that is valid for longer than that lets nobody join. From `nbf` to `exp`
there may be six hours and 50 seconds, because the server tolerates ten seconds between the clocks.
Tokens for the server API have no such limit, but see below for those that live for more than a
minute.

A token starts at the time at which it was signed, and a call of the server API has the time at which
its token starts. A decision counts for the tokens that start no later than its call, in whole seconds,
and for none that start later, however long the call takes. This holds while all who sign tokens and
calls share one clock that does not step back, and as long as this server runs. An operator therefore
keeps the clocks of the machines that sign in step.

The start of its token is the time of a call only when each call gets a token of its own. A token for
the server API that lives for more than a minute may be used again and again, so what it decides counts
from the moment the call arrives, by the clock of this server, and for the tokens the people concerned
have already joined with.

The clock of this server may differ from the one that signs by ten seconds. A token that starts later
than that is refused as not yet valid.

The rights of somebody who is in a room change through `UpdateParticipant`. When they come back to
their session with another token, they keep the rights they have. A change of the rights of somebody
who is not there is answered with `not_found` and is not remembered.

## Limits

They are constants in `crates/achilles-media/src/shell/limits.rs`, each with the reason for its
number.

| What | Limit | Past it |
|---|---|---|
| One session description | 1 MiB | closed with 1009 |
| One message without its session descriptions | 64 KiB | closed with 1009 |
| One ICE candidate | 2 KiB | closed with 1009 |
| One request to publish a track | 8 KiB | closed with 1009 |
| Name, metadata, attributes of a participant | 256 bytes, 4 KiB, 4 KiB | closed with 1009, or `400` at the join and in the server API |
| The join request, unpacked | 256 KiB | `400` |
| Messages of one connection | 50 per second, 500 at once | closed with 1008 |
| Bytes of one connection | 512 KiB per second, 8 MiB at once | closed with 1008 |
| One request to the server API | 64 KiB | `400` |
| Data in one `SendData` | 16 KiB | `400` |
| Names in one `ListRooms` or `SendData` | 1,024 | `400` |
| From the TCP connection to the join, or to a whole API request | 10 seconds | closed |
| A write without any progress | 10 seconds | closed |
| People who have joined | 1,024 | `503` |
| Connections from one address (IPv6: one /64) | 256 | `429`, or closed when no proxy is in between |

The limit on attributes counts every one a participant has, those of the token among them, whatever
its name is. Names that begin with `lk.rtc.` are for servers. A client that sets or removes one
itself is refused: with `401` at the join, and later with an answer that says so and changes nothing.

The other close codes are 1003 for a text frame, 1002 for a message that is not in the protocol,
1013 when the engine is busy, 1001 at a shutdown, and 1000 when the session has ended.

### Quiet connections

The server sends a WebSocket ping every ten seconds, as LiveKit does. A connection that takes nothing
any more is closed, see above. A client that answers no ping stays, and so does one that sends no
message for a long time: its media says whether it is there. Somebody whose media has not connected
within a minute after the join is removed.

A client that comes back with a new signal connection is told who left while it may not have heard
it, and then who is there. The server remembers the last 128 people who left a room, until everybody
in it has sent a message later than that.

### Places

There are 1,024 places for people who have joined. A person gets one when the token has passed, and
connections that have not joined do not count. When every place is taken, a join is refused with
`503`, and so is the question on `/rtc/validate`. This counts open connections. Somebody who lost
the network keeps the place in the room.

The server accepts 32 connections more than there are places. They are for short answers: that the
server is full, health checks and calls of the server API. When every connection is taken, a new one
gets the place of the oldest one that has not joined and carries no call of the server API with a
good token, and that one is closed. A connection that has ended, and is only open for the client to
read why, makes way as well and counts for nobody. Somebody who has joined, and a call under way,
never lose their place. When there is nobody else, the new connection is closed.

## Shutdown

On `SIGTERM` or `SIGINT` the server tells every client to come back with a new connection, closes
the connections with 1001 and refuses new ones with `503`. It waits five seconds for clients to go.
Then the engine closes every room and ends, and the webhooks that still wait are sent, the last
`participant_left` and `room_finished` among them. The webhooks get five seconds.

The engine waits five seconds at most, for all rooms together. While there is time it ends them one
after the other, so that their events are read. When the time is over, the rooms that are left end at
once, and the events that no longer fit are counted. The limit does not cover the work of ending
rooms and connections, which waits for nobody.

The whole shutdown takes 15 seconds at most, also when a part of it hangs. So give the process 20
seconds. Docker gives 10 unless it is told otherwise. A second signal ends the process at once.

| Exit code | Last line of the log | What it means |
|---|---|---|
| `0` | `the shutdown is complete` | Every part came to its end. |
| `3` | `the shutdown was cut off` | The 15 seconds were over, or a second signal came. The field `why` says which. |
| `1` | `the media server cannot run` | It never started. A wrong setting is reported on stderr. |
| `70` | `media engine panicked, the process stops` | The engine failed. |

Webhooks that are not delivered within their time are lost, and the log says how many. That alone is
still a complete shutdown. That number can be missing after a second signal and when the 15 seconds
are over.

## Log

One JSON object per line on stdout, as in `docs/conventions.md`. A line about a person has the
`sid` of the participant and the id of the room. No line has a name, a token, a session description, a
candidate or an address.
