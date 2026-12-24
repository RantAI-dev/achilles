# The media server

`achilles-media` is a process of its own that carries the audio, the video and the signalling of
meetings. It speaks LiveKit's protocol, so the web app talks to it with `livekit-client`. Nothing in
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
| `ACHILLES_MEDIA_NODE_IP` | required | New. The IP address at which clients reach the two media ports. Behind 1:1 NAT it is the outer address. |
| `ACHILLES_MEDIA_SIGNAL_PORT` | `7880` | New. TCP port of the signalling WebSocket and the health routes. |
| `ACHILLES_MEDIA_TCP_PORT` | `7881` | New. TCP port for media, for networks that drop UDP. Clients must reach it under the same number. |
| `ACHILLES_MEDIA_UDP_PORT` | `7882` | New. UDP port for media, one for all clients. Clients must reach it under the same number. |
| `ACHILLES_HOST` | `0.0.0.0` | The IP address all three ports are bound to. |
| `ACHILLES_TRUSTED_PROXIES` | empty | Comma-separated IP addresses or CIDRs whose `X-Forwarded-For` names the client. Without it every client behind the reverse proxy counts as one address and shares its limit. The same happens when a proxy in the list sends no `X-Forwarded-For`: everybody behind it counts as one client. |
| `LOG_LEVEL` | `info` | `trace`, `debug`, `info`, `warn` or `error`. Libraries, the engine among them, log warnings at most. |

The default ports are LiveKit's.

## Routes

| Route | What it does |
|---|---|
| `GET /rtc`, `GET /rtc/v1` | Checks the token, joins, and becomes the signalling WebSocket. The token is in `access_token` or in the `Authorization` header. |
| `GET /rtc/validate`, `GET /rtc/v1/validate` | The same checks without joining. A browser cannot see why a WebSocket was refused, so the client asks here. |
| `GET /healthz`, `GET /health` | `200` while the process answers. |
| `GET /readyz`, `GET /ready` | `200` when the engine answers. `503` when it does not, and during a shutdown. |

The signalling routes answer in plain text, as LiveKit's do. They are not part of our API, so
`docs/conventions.md` does not apply to their errors. The status decides what the client does:

| Status | When | What the client does |
|---|---|---|
| `400` | The request cannot be read, or something in it is over a limit. | Tries again, then gives up. |
| `401` | The token is missing, wrong, expired or withdrawn, or names another room. | Gives up at once. |
| `429` | Too many connections from one address. | Tries again. |
| `503` | The server is full, busy or going away, or the room is full. | Tries again. |

There is never a `404` on these routes. The client takes it for a server without `/rtc/v1`.

## Tokens

The API server signs a join token that lives for a minute. The media server sends the client a
fresh one right after the join, every 100 seconds, and whenever the engine reports a change of
rights or details. A fresh token lives for five minutes and says what the engine says about the
person at that moment, so it never grants more than they have.

The server remembers for six hours who was removed, which rooms were deleted and whose rights were
changed, and compares each join with it. A removed person needs a new token from the API server.

## Limits

They are constants in `crates/achilles-media/src/shell/limits.rs`, each with the reason for its
number.

| What | Limit | Past it |
|---|---|---|
| One session description | 1 MiB | closed with 1009 |
| One message without its session descriptions | 64 KiB | closed with 1009 |
| One ICE candidate | 2 KiB | closed with 1009 |
| One request to publish a track | 8 KiB | closed with 1009 |
| Name, metadata, attributes of a participant | 256 bytes, 4 KiB, 4 KiB | closed with 1009, or `400` at the join |
| The join request, unpacked | 256 KiB | `400` |
| Messages of one connection | 50 per second, 500 at once | closed with 1008 |
| Bytes of one connection | 512 KiB per second, 8 MiB at once | closed with 1008 |
| From the TCP connection to the join | 10 seconds | closed |
| A write without any progress | 10 seconds | closed |
| Connections in total | 1,024 | `503` |
| Connections from one address (IPv6: one /64) | 256 | `429`, or closed when no proxy is in between |

The other close codes are 1003 for a text frame, 1002 for a message that is not in the protocol,
1013 when the engine is busy, 1001 at a shutdown, and 1000 when the session has ended.

## Shutdown

On `SIGTERM` the server tells every client to come back with a new connection, closes the
connections with 1001 and refuses new ones with `503`. It waits five seconds for clients to go and
as long again for the engine to end, so give the process at least 15 seconds.

## Log

One JSON object per line on stdout, as in `docs/conventions.md`. A line about a person has the
`sid` of the participant and the id of the room. No line has a name, a token, a session description, a
candidate or an address.
