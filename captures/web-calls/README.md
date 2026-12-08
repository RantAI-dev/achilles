# Web calls, in-org

Captures for the web calls branch (`feat/web-calls`), taken on 2026-12-08 at 1440 x 900.

## Door 1 (in-browser demo, acting user Alex Morgan)

Before, on main 3acd7c78:

- `door1-before-dm-header.png`: the DM header with Jordan Lee has no call buttons.
- `door1-before-group-header.png`: the same for the Product Team group.
- `door1-before-profile-card.png`: Jordan's profile card has Message and Copy email only.

After:

- `door1-after-dm-header.png`, `door1-group-header.png`: audio and video call buttons.
- `door1-extdm-no-buttons.png`: no buttons in the ext_dm with Sam Rivera (cross-org).
- `door1-outgoing.png`: Alex calls Jordan, and the overlay shows "Ringing" with a countdown and Cancel.
- `door1-dock.png`: Jordan's simulated answer after 3 s, and the dock on the simulated stage.
- `door1-ended.png`, `door1-system-message.png`: after hang up, "Call ended · 0:13" and the system line.
- `door1-declined.png`: Elena Rossi declines, and the line reads "Missed video call", as on the server.
- `door1-incoming.png`, `door1-accepted-dock.png`: Elena calls back 8 s later, and Alex accepts.
- `door1-no-answer.png`: Maya Patel does not answer, and the call ends missed after 30 s.
- `door1-missed-notification.png`: Alex lets Elena's call back ring out, and the notification reads
  "Missed call from Elena Rossi".
- `door1-profile-card.png`, `door1-profile-call.png`: the Call button on the profile card rings Jordan.

## Door 2 (local server with LiveKit in `w37w-livekit`, seeded with `seed-dev`)

Before, on main:

- `door2-before-dm-header.png`: the DM header has no call buttons, and call system lines are plain text.
- `door2-before-profile-card.png`: no Call button.

After, with two browser sessions (Jordan Lee and Chris Walker) and fake media devices:

- `door2-after-profile-card.png`, `door2-after-dm-header.png`: the Call button, then the DM header buttons.
- `door2-jordan-outgoing.png`, `door2-chris-incoming.png`: Jordan calls Chris in their DM.
- `door2-chris-dock.png`, `door2-jordan-dock.png`: Chris accepts, and both reach the dock. Each page
  had one remote `<audio>` element with a `live` audio track, playing.
- `door2-jordan-ended.png`, `door2-chris-system-message.png`: Jordan hangs up, and both see
  "Call ended · 0:15".
- `door2-chris-laptop-ringing.png`, `door2-chris-laptop-after-accept.png`: a second Chris session rings,
  and its ring stops when the first session accepts. Only the accepting session shows the dock.
- `door2-transcript.txt`: the server's request log for both calls (start, accept, two meeting joins, leave).
