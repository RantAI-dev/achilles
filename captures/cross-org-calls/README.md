# Calls across organizations

Captures for the cross-org calls branch (`feat/web-cross-org-calls`, head 2802a319), taken on 2026-12-08 at
1440 x 900. The first run of these captures found that the caller's overlay and dock read "Someone" for a callee
from another org; 2802a319 fixes it, and the caller's overlay and dock captures below were taken after the fix.

## Door 1 (in-browser demo, acting user Alex Morgan)

Before, on main (copied from `captures/web-calls/door1-extdm-no-buttons.png` on `origin/docs/captures`):

- `door1-before-extdm-header.png`: the ext_dm header with Sam Rivera (Brightline Legal) has no call buttons.

After:

- `door1-after-extdm-header.png`: the ext_dm header with Sam Rivera shows the audio and video call buttons.
- `door1-extdm-outgoing.png`: Alex starts an audio call to Sam Rivera; the overlay reads "Sam Rivera, Ringing" with a countdown and Cancel.
- `door1-extdm-missed.png`: nobody answers; after 30 s the call ends, and the conversation shows "Missed call".
- `door1-external-group-header.png`: the external group "Brightline contract review", created in the demo with Sam Rivera as its external member, shows the audio and video call buttons next to the "External" badge.
- `door1-external-group-outgoing.png`: Alex starts an audio call in "Brightline contract review"; the overlay reads "Brightline contract review, Ringing" with Cancel.
- `door1-dm-header.png`: the in-org DM with Jordan Lee still shows its audio and video call buttons.

## Door 2 (local server against the existing development containers, seeded with `seed-dev`)

Two browser sessions, Alex Morgan (RantAI) and Sam Rivera (Brightline Legal), with fake media devices.

- `door2-after-extdm-header.png`: Alex's ext_dm header with Sam Rivera shows the call buttons.
- `door2-alex-outgoing.png`: Alex calls Sam Rivera in their ext_dm; the overlay reads "Sam Rivera, Ringing".
- `door2-sam-incoming.png`: Sam's incoming overlay, "Alex Morgan, Audio call, Ringing", with Decline and Accept.
- `door2-sam-dock.png`: Sam accepted; the dock shows Alex Morgan and Sam Rivera (You), both Connected.
- `door2-alex-dock.png`: Alex's dock on the same call; the dock shows the Sam Rivera tile and Alex Morgan (You), both Connected.
- `door2-alex-ended.png`: Alex hangs up; "Call ended · 0:16" in the overlay, and the conversation shows the same line.
- `door2-sam-system-message.png`: Sam's view after the hang-up in the earlier run; the conversation shows "Call ended · 0:15". It is not from the same run as `door2-alex-ended.png`.
- `door2-transcript.txt`: the server's request log for the earlier run's two calls (start, accept, meeting lookups and joins, leave), request lines only. It is not from the same run as `door2-alex-ended.png`.
