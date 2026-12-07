# Calendar, Meetings and Calls (W3)

The design for wave 3, agreed in planning on 2026-12-07. The product rules are in
`docs/REQUIREMENTS.md` §4.4 and §4.5 and the architecture in `docs/ARCHITECTURE.md` §4.7 and §4.10. This
file records the decisions those sections leave open. The backlog rows are W3-0a to W3-9w in `BACKLOG.md`.

## Scope

Ships in W3:
- Calendar: personal, team and room calendars, single and recurring events, rooms with conflict checks,
  free/busy, availability on the profile card, RSVP and propose time, reminders, org working days and holidays,
  "Add Achilles Meeting".
- Meetings: instant and scheduled meetings on LiveKit, join tokens, lobby, lock, mute, mute all, kick, end,
  screen share, raise hand and reactions.
- Calls: ringing 1:1 and small-group calls from a DM, a group or the profile card, then cross-org calls.
- Optional, last: recording to blobs and the `meeting.recording_ready` event. W3 closes without it.

Deferred: Smart Schedule (W7), AI minutes and transcript (W7-5), Google and Outlook sync, email invites,
`.ics` import and export, breakout rooms, virtual background, co-viewing, the meeting invite chat card, a
follow-up event from chat, and room approval routing (W6-3).

## Shared infrastructure (W3-0a)

- `achilles-db` holds the generic outbox writer, the claim and retry loop, `scheduled_jobs` and one shared
  `Arc<Notify>` that every writer and the sweeper use to wake the dispatcher.
- `outbox_events.delivery_mode` is `aggregate`, `targeted` or `consumer_only` (default `aggregate`). An
  `OutboxAggregateHandler` trait routes `aggregate` rows; `achilles-message` registers the `conversation`
  handler at boot with its hydration, history cut and quote logic. Unknown aggregate types fail closed.
- `scheduled_jobs` rows have `org_id NOT NULL` and `run_at`; the sweeper claims due rows with
  `FOR UPDATE SKIP LOCKED` every few seconds. Ring timeouts, the empty-call reaper, LiveKit evictions and
  calendar reminders all use it.
- `MembershipHook` becomes composite. `ConferenceProvisioner` and `LiveMeetingAvailability` traits live in
  `achilles-core` with no-op defaults; `achilles-server` binds the real ones.
- A test-only endpoint, mounted only when `ACHILLES_ENV=test` and absent from OpenAPI, takes
  `{ orgId, advanceSeconds?, kind? }` and runs that org's due jobs at once. The demo copy lives in
  `contractFixtures`.

## Calendar

Tables:
- `org_calendar_settings`: working-day bitmask matching the profile, start and end minutes, week start,
  default zone.
- `org_holidays`, and `meeting_rooms` (capacity, `equipment text[]`, `approval_required` stored only,
  archived).
- `calendar_events`: organizer, layer `personal | team | rooms`, kind `event | ooo`, `show_as`, visibility,
  title, description, location, `room_id`, `conference` jsonb, `agenda_doc_id` null, all-day dates or
  wall-clock start plus duration plus `time_zone`, `rrule`, `series_id` plus `recurrence_instance_start` for
  exceptions, cancelled.
- `calendar_event_attendees` (rsvp `needs_action | accepted | declined | tentative`, proposed times) and
  `calendar_event_instance_rsvps`.
- `room_bookings`, keyed by `(event_id, recurrence_instance_start)`, with `slot tstzrange` and
  `EXCLUDE USING gist (room_id WITH =, slot WITH &&)` (`btree_gist`).

Rules:
- Time zones are validated against the existing allowlist in `achilles-contacts`; a test checks that every
  allowlisted zone resolves in `jiff`. The allowlist file does not move.
- Recurring events store local wall-clock start plus IANA zone. Expansion uses `jiff`: the earlier instant
  for a DST overlap, shift forward for a gap. All-day events store dates only; for free/busy they project to
  midnight to midnight in the owner's zone, falling back to the org default zone.
- RRULE subset: `DAILY | WEEKLY | MONTHLY | YEARLY`, `INTERVAL`, `BYDAY`, `BYMONTHDAY`, `COUNT <= 500`,
  `UNTIL <= +5 years`. Rust and the TypeScript copy in `apps/web/src/lib/` run one shared JSON fixture file.
- A recurring event with a room needs `COUNT` or `UNTIL` and at most 12 months or 365 occurrences, else 400.
- Edit scopes: `this` writes an exception row; `following` deletes the old series' exceptions and holds from
  the split point, caps the old series and starts a new one; `all` clears exceptions and holds and rebuilds,
  aborting on any conflict. Moving or cancelling one occurrence updates its hold in the same transaction.
- `POST /v1/calendar/rooms/availability` returns booked dates for a room and a time or series, with
  `excludeEventId`, `editScope` and `instanceStart` for edits. A booking conflict returns 409
  `room_booking_conflict` with no extra fields; the form calls availability again to show the dates.
- Audit actions are `calendar.room_booking_conflict` and `calendar.room_booking_blocked` (the prototype names
  in REQUIREMENTS §4.4 map to these), written in their own transaction.
- A guest's request anywhere under `/v1/calendar/rooms`, including a method or path with no route, gets 403
  `permission_denied` and one `calendar.room_booking_blocked` row before any query, path id or body is
  read. Two outer layers answer before the handler runs and write no row. With CORS origins configured,
  the CORS layer answers `OPTIONS`. The origin guard answers a write with 403 when its `Origin` is not
  allowed, when it carries a session cookie and no `Origin`, or when it has more than one `Origin`.
- Masking happens in Rust before serialisation. A `busy` row is exactly
  `{ startAt, endAt, showAs, ownerId, ownerDisplayName }`. On the Rooms timeline a non-attendee sees room,
  time and booker name for personal and team events. Guests get `hidden` and no Rooms view. Profile-card
  availability (`available | in_meeting | busy | ooo`) uses the same guest and teammate rules, else `unknown`.
- Window reads cover at most 93 days.
- One reminder job per event for its next occurrence, rescheduled when it fires and recomputed on edit,
  cancel or decline. Reminders use `actor_id: None` so the organizer's own reminder is not dropped.

## Meetings

- `meetings`: `org_id` (null only for cross-org calls), kind `scheduled | instant | call`, status, host,
  `calendar_event_id`, `conversation_id`, lobby, locked, `livekit_room_name`.
- `meeting_participants`: `(meeting_id, participant_org_id, user_id)`, role, admission state; tuples
  `meeting:{id}#host` and `#participant` are written per org.
- LiveKit sits behind `MediaPlane`, which gains `remove_participant` and `delete_room`. Twirp RPC, join JWTs
  and webhook signatures are written on the existing `hmac` and `sha2` crates.
- Join tokens last 60 s and are minted right before connect, after perm, lock and lobby checks. A guest
  without a meeting tuple gets 404 before any lobby path. Browsers never get `roomAdmin`.
- Missing `ACHILLES_LIVEKIT_*` makes meeting routes return 503 `unavailable`. `ACHILLES_MEDIA_PLANE=noop`
  is allowed only when `ACHILLES_ENV` is `development` or `test`. Capabilities are computed at startup:
  `meetings` and `calls` appear only with a media plane.
- The LiveKit webhook is `/internal/webhooks/livekit`, which Caddy does not proxy. It reads the raw body,
  checks the JWT (`exp`, `nbf`) and the body SHA-256 in constant time, and deduplicates by event id.
  Presence follows LiveKit `participant.sid`; a `participant_left` for a stale sid is ignored.
- A reaper job ends calls with no participants for 60 s or older than 12 h. Evictions (kick, removal,
  deactivation) are `scheduled_jobs` rows written in the same transaction and run after commit with retries.

## Calls

- `calls` (meeting id, conversation id, media kind, scope `direct | group`, state `ringing | active | ended`,
  end reason, ring expiry) and `call_participants` (state, `answered_client_id`). A partial unique index allows
  one live call per conversation; a second caller joins it.
- Every transition is an HTTP mutation. Lock order is `chat_channel_counters` first, then `calls`.
- Rings last 30 s on all of the callee's devices. `clientId` is a per-tab in-memory UUID; a competing accept
  gets 409 `call_already_answered`, the same `clientId` is idempotent.
- A callee in Do Not Disturb gets `call.ringing` with `isSilent: true`; the call ends as missed after 30 s, so
  the caller cannot tell DND from no answer.
- Groups ring when they have at most 12 active members; larger groups get a "Join call" banner and a card.
- `GET /v1/calls/active` and an `activeCall` field on conversation reads (filled through an
  `ActiveCallReader` port, null without a media plane) restore the ring and banner after a reload.
- Ended and missed calls write system messages (`CallEnded`, `CallMissed`, optional `mediaKind` and
  `durationSeconds`, skipped when absent) unless the conversation is dissolved or archived.
  `ChatNotificationSource` skips system messages; `CallsNotificationSource` produces `call_missed`.
- `achilles-message` calls a `ConversationLifecycleHook` inside removal, leave, dissolve and archive. The
  calls implementation revokes the user's participant row and tuples, ends the live call on dissolve or
  archive, and queues a LiveKit eviction only when a call is live. Join tokens for call meetings re-check
  conversation membership.
- Until W3-8, calls in `ext_dm` and external groups are refused and their buttons are hidden.

## Recording (optional)

`BlobService::register_server_object` with its own size cap (the 100 MiB upload cap stays), SHA-256 computed
by a job after `egress_ended`, playback through a meeting-authorized download. Recording an `ext_dm` call
returns 409. Egress and Valkey run only with `ACHILLES_LIVEKIT_EGRESS_ENABLED`, one recording at a time on
staging.

## Staging

- W3-0b: `install.sh` appends missing LiveKit keys to an existing `staging.env`, renders
  `/etc/achilles-staging/livekit.yaml` (mode 600: `rtc.node_ip`, `use_external_ip: false`, keys,
  `webhook.api_key`, `webhook.urls`), restarts the firewall unit (`enable` then `restart`), and opens
  7881/tcp and 7882/udp to the LAN in `DOCKER-USER` and UFW. The owner runs `install.sh` on the VM before
  W3-0c merges.
- W3-0c: LiveKit in Compose with a static IP on 10.203.71.0/24, the rendered config mounted read-only, Caddy
  and Vite proxy `/rtc` and `/rtc/*`, and a WebRTC smoke script.

## Two doors and the gate

- Each follow-up backend row registers its contract suite under its own key (`calendar.recurrence`,
  `calendar.rsvp`, `calendar.notifications`, `meetings.recording`, `calls`); the matching web row adds that key
  to `MIGRATED_MODULES`. A capability enters the server list in the same PR, so server and demo never
  differ, and the protected capability tests keep exact equality.
- The demo stage sits behind a transport `MediaSessionAdapter`; UI components never check the mode.
- Fixtures for calendar and meetings use fixed dates and UUIDs, are optional when absent, and need no
  LiveKit config to seed.
