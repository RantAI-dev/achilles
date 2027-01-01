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
- Chat inside a meeting: text messages between the people in a scheduled or instant meeting, kept with the
  meeting and shown per session.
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
  exceptions, `cancelled_at` plus `cancelled_by` (who cancelled, read with a `LEFT JOIN` on `users`).
- `calendar_event_attendees` (rsvp `needs_action | accepted | declined | tentative`, proposed times) and
  `calendar_event_instance_rsvps`.
- `calendar_event_removals`: one row per person who removed a cancelled event from their own calendar,
  unique on `(event_id, user_id)`.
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
- A `following` edit after the first occurrence starts a new series. When the edit keeps the series Achilles
  link, the split starts a new meeting for the new series after the commit. A guest cannot host that meeting,
  so the edit answers 403 `permission_denied` before any write when the caller is a guest and the split would
  start one. The edit passes when the patch drops the link, turns the event `ooo`, or sends another provider's
  link. It also passes when the series has no Achilles meeting, at the first occurrence, and when nothing
  changes. A guest's room refusal on the same edit comes first and writes its one audit row. The meeting
  refusal comes before the 409 `room_booking_conflict` and writes none.
- One occurrence can lose its meeting without ending the series meeting: a `this` PATCH with `conference: null`
  (a virtual occurrence, or an existing exception addressed by the master id or its own id) clears only that
  row. No provisioner call follows, the master and every other row keep the link, and later title, time or
  attendee edits of that occurrence keep it without a meeting and leave the series roster unchanged. Turning
  it back on with `this` echoes the master's stored Achilles link object unchanged in the PATCH: the whole
  object must match, so the right `meetingId` with another `joinUrl` is still 400 `invalid` on `/conference`,
  as is any other client-supplied `meetingId`. Besides the exception row's own stored value, the master's
  current Achilles link is the only accepted echo, and only while the master still holds it. Scopes `all` and
  `following`, single events, and the `/conference` endpoints on an exception id are unchanged.
- Changing one occurrence to another provider's link changes only its own row and calls no provisioner.
  Changing one occurrence to kind `ooo` strips its Achilles link; the series meeting continues, and an own
  meeting of that occurrence ends at once. An `ooo` PATCH echoing the link ends with no link, and is a no-op
  with no audit row when the `ooo` occurrence had none. Another provider's link on that occurrence stays.
- An occurrence can carry a meeting of its own. `POST /v1/calendar/events/{masterId}/conference/occurrence?instanceStart=<key>`
  turns the meeting on for that one occurrence, virtual or stored, and answers 200 with that occurrence's event.
  The stored link is `{ "provider": "achilles", "meetingId": ..., "joinUrl": ..., "occurrenceEventId": "<exception row id>" }`.
  A link is the row's own when it is an Achilles link and `occurrenceEventId` equals the storing row's id. Series
  and single links keep their three keys and never carry `occurrenceEventId`. A client can never set or copy
  `occurrenceEventId` to another row: the only accepted echoes in a PATCH are the addressed row's own stored link
  and, for an exception, the master's current Achilles link, each matched as a whole object. `POST` and
  `DELETE /conference` on an exception id stay 400, and an `all`, `following` or single edit never carries an own
  link to a master. The occurrence route refuses a guest or a non-organizer with 403, an unknown or invisible
  event with 404, a non-recurring event, an exception id, a missing, malformed or off-rule `instanceStart`, and
  an `ooo` occurrence with 400, a cancelled series or occurrence with 409, and a missing media plane with 503.
  When the occurrence already carries an Achilles link the route answers 200 with it and makes nothing. When the
  master carries an Achilles link a stored occurrence gets that link back and no meeting is made, and a virtual
  occurrence stays virtual: the route answers 200 with the view it already shows and writes no exception row
  and no audit entry. Otherwise a meeting is provisioned for the exception row and stored on it, with the row's
  attendees, RSVPs and room hold carried over as a `this` edit carries them. Two calls racing on one occurrence
  leave one meeting and one exception row, and both answers name it.
- Results for an occurrence with its own meeting M1 on a series with none:

  | Write | Result |
  |---|---|
  | `this` PATCH `conference: null`, another provider's link, or kind `ooo` | M1 ends at once, live or idle (`cancel`). |
  | Cancel that occurrence | `event_cancelled(M1)`: idle ends now, live runs on and ends for good at its close. |
  | Cancel another occurrence | Nothing. |
  | `this` PATCH of title or attendees | M1's title and roster follow the row. Time changes do nothing. |
  | `all` PATCH, or `following` at the first occurrence | The exception is reset, so it has no meeting; `event_cancelled(M1)`. |
  | `following` PATCH or cancel at or before the occurrence | The row goes; `event_cancelled(M1)`. |
  | `following` after the occurrence | M1 unchanged. |
  | Whole-series cancel (and its repeat) | `event_cancelled` for M1 and every other own meeting, and for the series meeting. |
  | `POST /conference` on the master later | The series gets M2 on every row except `ooo`, other providers' and own links. M1 stays on its occurrence. |
  | `DELETE /conference` on the master | M2 ends, M1 stays. |
  | `this` PATCH echoing the master's link on the occurrence | It follows M2; M1 ends (`cancel`, the link was replaced). |
- `DELETE /conference` on a master clears the master and only series rows whose Achilles `meetingId` is the removed
  one, then cancels the meeting; another provider's link on an exception survives, and an occurrence's own meeting
  survives too. `POST /conference` on a master updates the master and, except `ooo` rows and rows with their own
  meeting's link, the series rows whose stored conference matches the master's value read under the lock or is any
  Achilles link: a first add links plain exceptions and tombstones, a tombstone naming an earlier meeting of the
  series follows the new one, and a repeated add relinks nothing that was dropped or switched to another provider.
  The same storage rule links a split's new series. An `all` edit resets every live exception, so an occurrence
  that had dropped the meeting gets the series' meeting back, and `following` does the same from the split on.
  After the series meeting is removed and added again, a dropped occurrence gets the new meeting too (its null
  equals the master's old null; telling the two apart would need a migration).
- Removing a meeting follows one rule for every caller who organizes the event.
  `DELETE /v1/calendar/events/{eventId}/conference` and a PATCH with `conference: null` and scope `all` both
  clear the link and end the meeting. Only the organizer can remove a meeting. A guest who does not organize
  the addressed event gets the same 403 `permission_denied` for every id, whether the event exists or not.
  Every other conference request of a guest stays 403, including both POST routes.
- `POST /v1/calendar/rooms/availability` returns booked dates for a room and a time or series, with
  `excludeEventId`, `editScope` and `instanceStart` for edits. A booking conflict returns 409
  `room_booking_conflict` with no extra fields; the form calls availability again to show the dates.
  Without `rrule`, a `following` or `all` edit also checks the occurrences of the series' stored rule, so a
  clash on a later date lists its date before the form has loaded the rule.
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
- Every cancel writes `cancelled_by` with `cancelled_at`. Event responses carry `cancelledById` and
  `cancelledByDisplayName` flat beside `organizerId` and `organizerDisplayName`, both null on a live
  event; an occurrence expanded from a cancelled master carries the master's values. A new tombstone
  copies its master's attendee rows in the cancel transaction, so the series' invitees see the slot.
- `GET /v1/calendar/events` takes `includeCancelled` (boolean, default `false`). The default output is
  unchanged and live-only. With `includeCancelled=true` the list also returns cancelled rows the caller
  organizes or attends (any RSVP, declined included), minus the caller's removals on the row or its
  master; a team viewer who is neither does not see a cancelled team event. `GET` on one event keeps its
  wider access rule. A whole-series cancel shows the cancelled master expanding, with its cancelled
  exceptions at their own moved times; one cancelled occurrence shows only its slot, and a tombstone
  whose slot its master no longer has is not listed. Cancelling "this and following" past the first
  occurrence cuts the tail as before and does not show it.
- `POST /v1/calendar/events/{eventId}/remove-from-calendar` returns 204 and is idempotent. The caller
  must organize or attend the addressed row or its master, else 404 `not_found`; a live event (and
  master) is 409 `conflict`. The removal is stored on the row the id names, except for an exception of a
  cancelled series, where it is stored on the master, so removing one expanded occurrence hides the
  whole series for that caller while removing a tombstone hides only its slot.
- Free/busy, profile availability, room availability and reminders stay live-only and never see a
  cancelled row. Cancelling a whole event or series follows the Feishu rules for a meeting link
  (help centre article 360024861134, https://www.feishu.cn/hc/zh-CN/articles/360024861134):
  cancelling one occurrence does not invalidate the series link; cancelling the event or all
  occurrences while no meeting is running ends the meeting at once; cancelling while it runs lets
  it continue, and people can still join by the link until it ends, after which the link stops
  working for good. Removing only the meeting (`DELETE /conference`, a PATCH that drops or
  replaces the link or turns the event `ooo`) still ends it at once, live or idle.
  Cancelling the occurrence that carries its own meeting reaches that meeting through
  `event_cancelled` and leaves the series meeting alone. Removing the own link from its row
  (a PATCH that drops or replaces it, or turns the row `ooo`) ends the own meeting at once,
  live or idle, and leaves the series meeting alone. Repeating the cancel of one occurrence does not
  send `event_cancelled` to its own meeting again; only a repeated whole-series cancel does. A failed
  notice from the first cancel is still retried by the job runner.
- Every meeting change a calendar write makes is durable before the write commits.
- The write inserts one `meetings.calendar_notice` job row for each affected meeting in the calendar write's transaction.
- A rollback writes no notice row.
- After the commit, the write tries each notice once.
- A notice that lands cancels its row.
- A failed try is logged and the row stays for the job runner.
- A try gives up after 5 s in one lock wait; that counts as a failed try.
- The job runner retries the row with backoff, at most 10 tries.
- After the last try the row is `failed` in `scheduled_jobs` with the last error.
- A recovery pass, separate from the job runner, runs such a failed notice again until it lands. It looks every
  60 seconds and waits longer between tries the longer the row has been failing, from 1 to 15 minutes.
- The row stays `failed` until a try lands and then reads `completed`. It never goes back to `pending`.
- The pass also runs rows that an older server marked `failed` after all their tries or as an unknown kind.
- The pass covers rows up to 7 days old. An older one stays `failed` until a person requeues it.
- A link removal does nothing while an event cancel for the same meeting still waits: the cancel lets a live
  call run on, the removal would end it.
- An invalid notice fails at once and is not retried. Its `last_error` starts with `permanent: `.
- The request holds no calendar lock while it tries a notice.
- A failed try never fails the request.
- A server version that does not know `meetings.calendar_notice` marks each due row `failed` at once. A server
  that knows it picks the rows up again by itself.
- Requeue rows older than 7 days with this statement:

  ```sql
  UPDATE scheduled_jobs
  SET status = 'pending', attempts = 0, run_at = now(), updated_at = now()
  WHERE kind = 'meetings.calendar_notice' AND status = 'failed'
    AND created_at <= now() - interval '7 days'
    AND last_error NOT LIKE 'permanent: %';
  ```

- The statement cannot trip the partial unique index on pending dedupe keys with rows the server wrote.
- Writer keys are unique per notice.
- A `not_stored` key has one row at a time, because a successor row is created only in the claim that completes its predecessor.
- If two failed rows ever share a dedupe key, the whole statement fails on that index and requeues nothing.
- Set the older duplicate to `cancelled` first, then run the statement again.
- A new meeting carries a `not_stored` notice due 60 seconds after it is made.
- If the calendar never stores its link, the notice ends the meeting.
- While the meeting is live and unlinked, the notice writes nothing and runs again in 60 seconds.
- Storing a link cancels the pending `not_stored` notice in the same transaction.
- Before a link this request made is stored, the calendar checks under its locks that the meeting is still open.
- Still open means neither ended nor stamped cancelled.
- If the meeting is not open, the store rolls back and nothing is delivered for that meeting.
- The request then makes a new meeting, at most three provisions in all.
- After the third failed check the request answers 409 `conflict`.
- A split whose third try fails answers 200 without a link, as a failed provision does.
- A split whose first try ends in a lock timeout tries once more.
- Deleting a team deletes its calendar events in the same transaction, and their meetings get the notice of a
  cancelled event: an idle meeting ends with `event_cancelled`, a live call runs on and ends for good when it
  closes. A series whose master belongs to the team goes whole. When only one occurrence belongs to the team,
  that row goes, its own meeting ends and the series goes on. If that occurrence was already cancelled, its row
  stays, without the team, so it does not show again. The job runner sends these notices.
- Repeating a whole-series cancel sends a fresh notice to the master's current link.
- It sends an event cancel without a roster to each row's own link.
- It sends an event cancel without a roster to any link on a row that still stands.
- Only another link left on a cancelled row gets a link removal.

## Meetings

- `meetings`: `org_id` (null only for cross-org calls), kind `scheduled | instant | call`, status, host,
  `calendar_event_id`, `conversation_id`, lobby, locked, `livekit_room_name`, and `cancelled_at`, which
  stamps a whole-event cancel received while the meeting was live, and the one that ends an idle
  meeting (null otherwise).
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
- Every write to `meetings.status` emits `meeting.status_changed` in the same transaction: one targeted
  outbox row per `meeting_participants` row, actor included and rejected rows included, each row's org
  being that participant's `participant_org_id`. The payload is
  `{ meetingId, status, startedAt, endedAt, endReason, updatedAt }` with times in
  `2026-11-11T08:30:00.000Z` format or null, read from the meeting row after the update. This covers
  create (a calendar-event create whose insert loses the conflict writes none), idle to live on the
  first join, the revert to idle after a failed room creation (to ended when the event was cancelled
  in between), the reaper and host-end close (scheduled back to idle, or to ended once `cancelled_at`
  is stamped; instant or call to ended), conference cancellation, and call end. A host end of an idle
  scheduled meeting writes no status, so it emits nothing. The stored `end_reason` for a meeting that
  a whole-event cancel ends before it ever runs is `host_ended`, or `empty` when the cancel came while
  a join was creating the room and the room failed, which clears `started_at`. A read answers
  `event_cancelled` instead when the meeting has status `ended`, a `cancelled_at` stamp and no `started_at`. The list,
  the detail and this frame all read that derived value, so they agree. The stored column keeps one of
  the older values because the previous server version reads the same row and knows only `empty`,
  `max_duration` and `host_ended`; its CHECK constraint refuses any other value. A meeting that was
  live at the cancel keeps its `started_at` when it closes, so it keeps its own end reason.
- Lobby admission changes emit `meeting.roster_changed` to every participant row, actor included:
  admit, deny, a knock (a pending participant's join attempt moving them to waiting), and a lobby
  toggle that changed admission states. Adding participants keeps the older rule: its
  `meeting.roster_changed` goes to every seated participant except the actor.
- A reaper job ends calls with no participants for 60 s or older than 12 h. Evictions (kick, removal,
  deactivation) are `scheduled_jobs` rows written in the same transaction and run after commit with retries.
- Cancelling follows the Feishu rules for a meeting link (help centre article 360024861134). One
  cancelled occurrence never blocks a join, idle or live, for attendee, host or guest; the calendar
  still shows that occurrence as cancelled with its Join disabled. Deleting occurrences one by one
  until none is left does not end the meeting either. A whole-event or whole-series cancel reaches
  the meeting through `event_cancelled`, while removing only the meeting (see the calendar rules
  above) reaches it through `cancel`, which ends it at once. The same two paths reach an
  occurrence's own meeting: cancelling its occurrence, or resetting it through `all` or
  `following`, uses `event_cancelled`, and removing its link from its row uses `cancel`.
  Under `event_cancelled`, an idle
  meeting ends at once; a live meeting only records `cancelled_at` — nobody is disconnected, no
  room delete is scheduled, the reap job is untouched — and every later close (host end, the empty
  reaper, the 12 h limit, a failed room creation on the first join) ends it for good with that
  close's own end reason instead of returning a scheduled meeting to idle. A repeated cancel is a
  no-op, live or after the end.
- Calendar changes reach a meeting through the durable notice in the calendar rules above. The
  notice handler reads the calendar when it runs. A meeting the calendar still links takes the
  current title and roster. A meeting whose link was removed ends at once. A meeting whose event
  was cancelled ends at once when idle and only records `cancelled_at` when live, and people the
  roster at the cancel no longer held leave the call. Running a notice twice, or an older one
  after a newer one, leaves the same meeting as the newest notice alone. A `not_stored` notice
  for a live, unlinked meeting writes nothing and schedules itself again in 60 seconds.
- At start the server also looks for open scheduled meetings whose calendar event row no longer exists
  in their org (ignoring any with a pending `not_stored` notice) and settles each as `event_cancelled`:
  an idle meeting ends at once and a live one records `cancelled_at` and ends for good at its close. A
  second start or a meeting whose event still exists changes nothing.
- A scheduled, calendar-backed meeting stays joinable for 30 days (720 hours) after its single
  event, own occurrence, or bounded series ends, and then closes for idle joins (`at_ms >= end_ms
  + 720h`) without storing `ended`:
  - Timed events and occurrences end at `end_at`; bounded timed series end at `recurrence_end_at`
    (or the latest open moved occurrence still carrying the series link, if later).
  - All-day events, all-day own-meeting exceptions, bounded all-day series, and moved all-day
    exceptions end at `(end_on + 2 days) 00:00:00.000Z` everywhere so every time zone has finished.
  - A moved occurrence carrying the series link extends a bounded series's end (and `expiresAt`)
    immediately, even before `recurrence_end_at`; dropping or replacing its link reverts it.
  - Cancelled or deleted events, an exception whose master is gone or cancelled or that no longer
    stores its own link, and a series cut by "this and following" past its new end + 720h close at
    once (`Closed` closes immediately even within 30 days). One cancelled occurrence never ends a
    series; an unbounded series never expires.
  - Moving an expired event forward or extending an expired series reopens the same meeting ID;
    changing only title, description, or attendees does not.
  - Meeting list and detail responses expose `scheduleState` (`upcoming` before end, `grace` from
    end until `end + 720h`, `expired` at or after `end + 720h`, or `null`) and `expiresAt`
    (`end + 720h` in UTC ISO-8601 ms, or `null`), computed on the database clock in one batched
    `ConferenceSeries::schedules` lookup per page outside any transaction. Ended, cancelled,
    instant, call, and unbounded meetings emit `null` for both, and a calendar lookup error on
    list or detail logs a warning and returns `null` rather than failing the read.
  - The web reads only `scheduleState`, never its own clock, through one function
    (`describeMeeting` in `apps/web/src/modules/meetings/state/meetingPresentation.ts`): `grace`
    reads "Past" and can still be joined, an idle `expired` meeting reads "Expired" and offers no
    Join while Participants, Notes and Chat stay readable, and a live meeting always reads Live. A
    join refused with `meeting_ended` refreshes list and detail and closes the open page until a
    refresh brings another `expiresAt`.
- A join to a scheduled, calendar-backed meeting asks the calendar (`ConferenceSeries`) once,
  before its transaction, whether the event or series has closed or expired. The answer is used
  only under the meeting row lock, and only when the locked meeting is idle: then a closed or
  expired schedule answers 409 `meeting_ended` and a lookup failure answers 500, in the strict
  order ended, series ended/expired, locked, admission (so a refused pending participant stays
  `pending` and is not moved to `waiting`). A live meeting is never refused for calendar reasons,
  expiry or error included, and when a live session later closes (without event cancel) it still
  returns to `idle` before the next idle join is refused; the host gets no exemption from the
  idle refusal. An idle meeting left with `cancelled_at` stamped (by an older server) also counts
  as ended for a join.
- Who a series meeting lets in is the union of the invitations to the master and to every standing occurrence
  that carries the meeting. A person invited to one occurrence may join, sees the meeting in their list, and
  stays admitted while any standing occurrence still invites them. RSVP does not change this. Past occurrences
  count. Two people each invited to a different occurrence see each other in the one meeting. Someone the
  host removed from the call stays out when invited to another occurrence; the host's admit lets them back in,
  and so does losing every invitation and being invited again. Losing the last standing invitation ends the
  access at once: the join answers 404, the meeting leaves their list, and a live call evicts them. A roster
  sync follows every calendar write that changes the union, and also any write to a series whose computed
  roster differs from the master's own attendees, which heals a series whose last sync failed or that an
  older server wrote. There is no reconcile pass for older series. An own meeting lets in only the people on
  its own row, and losing that invitation ends their access the same way.

### Chat inside a meeting

Storage:
- `meeting_messages` (`session_number`, `seq`, sender, body), `meeting_message_counters` (the last `seq`; the
  first send makes the row) and `meeting_participant_sessions` (which sessions a person may read). Messages are
  neither LiveKit data messages nor a Chat conversation, and they go when the meeting row goes.
- `meetings.session_number` is 0 until the meeting first goes live and grows by one on every idle to live change.
  It never goes down, also not when the media room could not be made. `meetings.session_opened_at` is the
  `started_at` of the session the number counts.
- `seq` is contiguous per meeting, across its sessions. A person who may not read a session sees a gap in `seq`.
  A gap is not a lost message.

Who reads:
- The host reads every session. Another person reads the sessions recorded for them.
- A session is recorded for everyone with `admission_state = 'admitted'` when it starts, and for each person
  admitted while it runs. An invited person who stays away from a meeting without a lobby can read it. A person
  who waits in the lobby and is never let in cannot. Someone first invited in week 5 does not see weeks 1 to 4.
- The reset of `admission_state` between sessions changes no record. A person who waits in the lobby of session 5
  reads their sessions 1 to 4, not session 5.
- A kick or a deny deletes the record of the running session. While `admission_state` is `rejected` the person
  reads nothing. After the next reset they read their earlier sessions again, never the one they were kicked
  from, unless the host let them in again while it ran.
- Turning the lobby on during a session sends people who are not connected back to `pending`. Those who never
  connected in the running session lose its record. Those who did keep it: `joined_at` on the record is the first
  time the person connected, because `connected_at` is cleared when they leave.
- Removed from the event: the records go with the participant row and the meeting answers 404. A person added
  again starts with nothing from before.
- A deactivated member reads nothing and gets no message frame.
- A call (`kind = 'call'`) counts sessions and records nobody. Its text goes to the call's conversation.

Writing the records:
- `write_admission` in `achilles-meetings` is the only code that writes `admission_state`, calls included. After
  each write it brings the running session's records in line with the participant rows. A scan test fails on an
  `admission_state` write anywhere else.
- The caller holds the `meetings` row `FOR UPDATE`, so a record never lands in another session.
- A live meeting whose `session_opened_at` differs from `started_at` was started by a server version that does not
  know sessions. The next write to it counts the session first. At start the server also goes through every live
  meeting once, calls excepted, counts the uncounted sessions and fixes the records, so a session that ran across a
  deploy is complete. The pass changes nothing on a meeting this version ran alone.
- The pass skips a session that ended before this version started: its records may be wrong, but it holds no
  message, because a message only goes into the running session. This is why a server that has stored messages must
  not go back to a version that does not know sessions. Its kicks would leave the record of the session.
- A person who connected and left again under the previous version, in a session that is still running, counts as
  never connected. Turning the lobby on in that session takes their record away.

Delivery:
- A message writes one `aggregate` outbox row of type `meeting.message_created` with ids only, never the text. The
  handler reads the message and the people who may read its session when it delivers, so a late row never reaches
  a person who lost the session after the send. The frame is `{ meetingId, message }`.
- Every `MeetingService` write wakes the dispatcher after its commit.
- Message text is in `meeting_messages` and in frames and responses only, never in a log line or an audit row.

Routes and the chat switch:
- `POST /v1/meetings/{id}/messages` requires `Idempotency-Key` and `{ "body": string }` (trimmed, 1 to 4,000 chars, no control chars besides newline and tab) and answers 201 with `{ id, meetingId, sessionNumber, seq, senderId, body, createdAt }`. Checks run in order: 401, 413 over 64 KiB, 503 `unavailable`, 400 malformed id, 404 non-participant / 409 `conflict` on a call, 415 / 400 body and key, 409 `meeting_rejected`, idempotency replay (201, or 409 `conflict` on another text, also when ended, idle, or the switch is off), 409 `meeting_ended` / 409 `meeting_not_live`, 409 `meeting_not_admitted`, 409 `meeting_chat_disabled` (the host bypasses the lobby and switch checks; the caller need not be connected).
- `GET /v1/meetings/{id}/messages` takes `limit` (default 50, max 100) and at most one of `cursor`, `afterSeq`, `beforeSeq`, returning `{ "data": [...], "nextCursor": ... }` ascending by `seq` (default newest page, walking back) filtered to the sessions the caller may read. It works between sessions, after the end, and while the switch is off, returning an empty page when the caller may read no session.
- `PATCH /v1/meetings/{id}` accepts `isChatEnabled` (boolean; `null` is rejected). A change writes one `meeting.chat_setting_changed` audit row (`{ "isChatEnabled": ... }`) and one targeted `meeting.settings_changed` frame (`{ "meetingId", "isChatEnabled" }`) per participant row; sending the current value is a no-op. Meeting summaries and details carry `isChatEnabled` next to `isLocked` (default `true`; calls carry `true`).
- Error codes: `meeting_not_live` (409) and `meeting_chat_disabled` (409).

## Calls

- `calls` (meeting id, conversation id, media kind, scope `direct | group`, state `ringing | active | ended`,
  end reason, ring expiry) and `call_participants` (state, `answered_client_id`). A partial unique index allows
  one live call per conversation; a second caller joins it.
- Every transition is an HTTP mutation.
- Rings last 30 s on all of the callee's devices. `clientId` is a per-tab in-memory UUID; a competing accept
  gets 409 `call_already_answered`, the same `clientId` is idempotent.
- A callee in Do Not Disturb gets `call.ringing` with `isSilent: true`; the call ends as missed after 30 s, so
  the caller cannot tell DND from no answer.
- Groups ring when they have at most 12 active members; larger groups get a "Join call" banner and a card.
- `GET /v1/calls/active` and an `activeCall` field on conversation reads (filled through an
  `ActiveCallReader` port, null without a media plane) restore the ring and banner after a reload.
- Ended, missed and declined calls write system messages (`CallEnded`, `CallMissed`, `CallDeclined`,
  optional `mediaKind` and `durationSeconds`, skipped when absent) unless the conversation is dissolved or
  archived. A declined direct call writes `CallDeclined`, never `CallMissed`. A conversation's
  `lastMessage` carries the system payload, so the list words a call line for the viewer.
  `ChatNotificationSource` skips system messages; `CallsNotificationSource` produces `call_missed`.
- `achilles-message` calls a `ConversationLifecycleHook` inside removal, leave, dissolve and archive. The
  calls implementation revokes the user's participant row and tuples, ends the live call on dissolve or
  archive, and queues a LiveKit eviction only when a call is live. Join tokens for call meetings re-check
  conversation membership.
- Lock order: the conversation's `chat_channel_counters` row first, before any other row; then the contact pair
  advisory locks (shared) of a cross-org pair check, then the pair's two `org_members` rows (shared); then `calls`,
  `call_participants` by user, conversations and messages, `meetings`, `meeting_participants` by user.

### Cross-org calls

A call on an `ext_dm` or an external group is a cross-org call. Its meeting has `org_id` NULL and `host_org_id`
set to the initiator's org; `calls.org_id` is the initiator's org.

- Every row about a person lives in their own org, the org of their roster row: `call_participants`,
  `meeting_participants`, the `meeting:{id}#host` and `#participant` tuples with their `permission.granted` and
  `permission.revoked` audit rows, `call_missed` notifications and targeted events (`call.ringing`,
  `call.ring_stopped`, `call.missed`). Ring timeouts and other call jobs run under the initiator's org.
- Starting or answering a call in an `ext_dm`, and minting its join token, needs the contact pair accepted on both
  sides (else 403 `permission_denied`), then both memberships active and non-guest (else 409 `conflict`, as for an
  in-org DM whose peer is inactive). The contact check answers first. It reads the pair under the contact pair
  lock that block and remove hold exclusively, so a start racing a block either waits and is refused, or commits
  first and is ended by the block's job.
- An external group rings every active member of every org, at most 12 in all, except a member who has blocked
  the caller or whom the caller blocked. That member may still join the call. DND is read in each callee's org.
- Blocking or removing a contact ends a ringing or live call on that pair's `ext_dm` with `conversation_closed`:
  no system message and no missed-call notification. In an external group it stops only the other person's ring on
  a call one of the two started, and a ringing call left with nobody ringing ends `cancelled`. A call started
  after the block or remove is left alone. Deactivating a member revokes them from every live call; a direct call
  ends (`cancelled` while ringing, `completed` once answered). Both run as jobs after the block or deactivation
  commits; deactivation queues a second job 15 s later for a call start that read the member as active and
  committed after the first job.
- What one org may read about the other side of a call: per participant `userId`, `state`, `joinedAt`, `leftAt`,
  and on the meeting `userId`, `role`, `admissionState`, `isConnected`. Each person sees only their own `myState`,
  `isSilent` and answering device. LiveKit metadata of a cross-org call is `{ meetingId, userId }`, with no org id.
  Org ids, tuples, audit rows, notifications, DND state and job rows never cross; LiveKit identities do, because
  the room shows them to everyone in it.
- Admins of either org who are not in the conversation get 404 on the call and its meeting.

## Recording (optional)

- **Method.** LiveKit `RoomComposite` Egress with the Achilles recording template
  (`apps/web/recording-template.html`, loaded from `ACHILLES_RECORDING_TEMPLATE_URL`) in its `speaker`
  layout, writing a single MP4
  (H.264 video, AAC audio) at 1280x720, 20 fps and 1.2 Mbps (roughly 570 MB per hour). This is the
  P0 target measured locally on a 4 CPU / 8 GB cap: 24 fps at 1.5 Mbps with a 2.0 CPU limit throttled
  Egress heavily (22.5%), while 20 fps at 1.2 Mbps with 2.5 CPUs and a continuous 1080p scrolling
  screen stream was exercised in a post-fix 10-minute local run. That run passed the six media, API,
  and peak-memory thresholds (0.02% packet loss, 9.63 ms p95 jitter, 0% dropped frames,
  0 silencedetect audio gaps, 101.4 ms API p99, 0.88 GB peak stack memory). Those numbers carry
  qualifications: the API p99 (101.4 ms) hit the local Perl `/ready` probe (`psql SELECT 1`), not
  the Rust Achilles server; the peak stack memory (0.88 GB) covers Postgres, SeaweedFS, Valkey,
  LiveKit, Egress, and the Perl probe, excluding the Rust server, web app, and Caddy; the 0%
  dropped frames used PTS-gap checks only, before visual duplicate-frame detection for Egress
  `videorate` duplicates was added; LiveKit's jitter histogram buckets are 1, 10, 30 ms, so
  9.63 ms is an interpolation inside the <= 10 ms bucket; and the local backup check ran
  `pg_dump`/`pg_restore` on a one-row test table, not `deploy/staging/bin/backup.sh`. But the script's overall
  verdict was `FAIL` because host-wide swap grew by +33.5 MiB on the shared dev machine. That run
  recorded neither OOM counters nor audio PTS gaps, so it stays `FAIL` under the rule in effect
  when it ran and is not re-scored as a pass under the rule below. A later 150 s local run at
  2.5 CPUs and 2 encoder threads, with the same 20 fps screen share, failed on visual duplicate
  frames: Egress hit CFS quota throttling (177 periods, 6960.8 ms, 4.6% of the run) during
  Chromium decode and layout bursts, freezing all 5 independent video tiles at once
  (`tblend YMAX = 0..6`) and duplicating 2.46% of frames (75/3046, above the 2.0% limit), even
  though LiveKit peaked at 60.6% with no throttling and the total stack peaked at 333.9% of the
  400% cap. Raising the defaults to 3.0 CPUs and 3 encoder threads (still `cpu_shares` 256, so
  Egress keeps low CFS weight against the meeting) removed that failure in a repeat 150 s local
  run: every threshold passed (exit 0, `PASS`) — packet loss 0.06% (sub 0.06%, srv 0.05%), p95
  jitter 9.66 ms (interpolated inside the 1/10/30 ms buckets, within the <= 10 ms limit), dropped
  frames 1.16% (PTS 0, dup 36/3110), recording duration 155.5 s against the 150.0 s target,
  0 audio gaps of at least 100 ms by both `silencedetect` and capped-nominal-frame PTS (max
  0 ms), screen share with 0 errors and 379198987 bytes streamed, API p99 103.1 ms from the
  local Perl `/ready` probe, peak stack memory 0.73 GB for the local 6-container stack excluding
  the Rust server, web app, and Caddy, container swap delta 0.0 MiB with container swap off,
  0 OOM kills and 0 restarts, and host swap +0.0 MiB (2421 pages) reported as info only.
  Egress throttling dropped to 13 periods and 164.0 ms (0.11% of the run); LiveKit averaged
  48.3% and peaked at 88.9% with no throttling; the total stack averaged 224.9% and peaked at
  368.5% of the 400% cap. The MP4 was 24.63 MB at 1329 kbps over 155.5 s, stop and upload took
  0.9 s, hashing 0.2 s, the one-row `pg_dump`/`pg_restore` check 5.9 s (ok), and a Range request
  returned 206 (`yes`). The stack containers run with
  `--memory-swap` equal to `--memory`, so container swap is disabled by configuration and
  exhaustion surfaces as an OOM kill. The measuring script therefore judges swap and OOM by mode.
  In local mode every stack container must show zero container swap (cgroup peak and current) with
  no OOM kill or restart (`oom` and `oom_kill` counters plus running and `started_at` compared
  between the first and final samples); host swap is reported as info only, because the dev
  machine is shared and other work can swap without the stack doing so. On the dedicated staging
  VM (target mode, the strict default when no mode is given) the same container checks apply and
  host swap must not grow either. The trade-off is honest: a local pass cannot prove host-wide
  memory headroom, and with swap off an OOM kill arrives later than swapping would, so local
  results only show the local limits held and the staging run decides 4 or 8 CPU. Audio timestamp
  gaps and swap must still be re-verified in the clean 60-minute local run and the dedicated
  staging run, which remain pending.
- **The meeting wins.** One recording at a time per machine, enforced by the database rather than by
  Egress. The Egress container has a CPU limit, low CPU weight (`cpu_shares`), and a memory limit, and
  its config matches those bounds; the measured defaults are a container limit of 3.0 CPUs with
  `cpu_shares` 256, `mem_limit` 2560m, and `memswap_limit` 2560m, and `room_composite_cpu_cost` /
  `web_cpu_cost` 3.0, `video_encoder_threads` 3 (an integer `uint` that now matches the 3.0 CPU
  budget directly), `memory_source` `cgroup`, `max_memory` 2.0, `memory_kill_grace_sec` 15,
  and `memory_cost` 0 (`max_memory` stays below the container memory limit and exceeds Egress's idle
  footprint plus 1 GB of headroom). If no capacity is available, start returns `503` with a clear
  error code and the meeting continues unaffected.
- **States.** `starting`, `recording`, `stopping`, `processing`, `ready`, `failed`. Egress RPC calls run
  outside the database transaction with a 20 s timeout. A reconciliation job compares database rows with
  active Egress jobs: it adopts or stops active Egress jobs unknown to the database and closes stalled
  rows. Because `ListEgress` reads Redis/Valkey and keeps reporting active after a hard Egress crash,
  the job also checks that the room still has its recorder participant. Measured in P0: LiveKit's
  recorder is a hidden participant with identity `EG_<egress_id>`, `kind: "EGRESS"` and
  `permission.hidden: true`, for which LiveKit fires `participant_joined` / `participant_left`
  webhooks that the handler must ignore explicitly (`kind == "EGRESS"` / `hidden == true`; the `EG_`
  identity already fails `Uuid::parse_str`). After a hard kill, `ListParticipants` drops `EG_*` and
  `ListRooms.active_recording` clears while `ListEgress` stays `EGRESS_ACTIVE`, and LiveKit fires the
  recorder's `participant_left` within roughly 15-25 s, so that webhook plus the room checks detect
  the crash. `processing` does not hold the one-recording lock. The REC indicator turns on as soon as
  the row is `starting`, not only after the webhook, so nobody is recorded without notice. A
  `starting` row that does not advance within 30 s is stopped and the host is notified.
- **Who talks to Egress.** A meeting close only commits the row as `stopping`; it calls no LiveKit and
  schedules no sweeper job, so a slow LiveKit never holds up kicks or ring timeouts. The comparing task
  (every 10 s, or when woken) sends the stop. A start that LiveKit certainly refused (404 or another
  4xx except 408 and 429) ends as `failed`; a timeout, a transport error, 408, 429 or a 5xx leaves the
  row in `stopping` with the lock held until the comparing task has seen that no recorder runs. No row
  holds the lock for ever: `stopping` ends as `failed` after 15 minutes even when LiveKit never answers.
- **Stops.** A recording stops when the host stops it, when the meeting closes, at 4 hours, or at 3.5 GiB.
  The file written up to that point is kept and registered, including when Egress stops for a deploy or
  its memory limit: the container stops with `SIGINT` and a 90 s grace period so Egress finishes the
  MP4. A finished file is recognized by a non-empty `location` and size > 0 in the `egress_ended`
  webhook rather than by webhook status alone, because graceful or limit-triggered stops arrive as
  `EGRESS_FAILED`. Measured in P0: the 3.5 GiB `file_output_max_size` cap ends the job as
  `EGRESS_LIMIT_REACHED` — also with a non-empty `location`, size > 0, and a playable MP4 — and can
  overshoot the cap slightly (~1.5 MiB) while polling and flushing, which is why the cap is 3.5 GiB
  against the 4 GiB register limit. `SIGINT` (docker stop with the 90 s grace period) and a
  `max_memory` kill (after `memory_kill_grace_sec`) both arrive as `EGRESS_FAILED` yet still leave a
  playable MP4 in S3. A recording is lost only when the process or host dies hard; the row then moves to
  `failed`, the host is notified at once, and the host may start again. Each ended recording stores an
  `end_reason`, and the host is notified whenever a recording ends during a live meeting without their
  action. No segmented output and no HLS. The hidden Egress recorder participant never counts as a
  meeting participant.
- **Storage.** Egress writes to S3 under `egress/{org_id}/{recording_id}.mp4` with no manifest, using an
  S3 credential permitted only to write under `egress/*`. Measured in P0: Egress writes the MP4 `moov`
  atom after `mdat` (not faststart), but SeaweedFS answers `Accept-Ranges: bytes` with HTTP 206
  Partial Content, so players can still seek by issuing Range requests — one tail Range request
  fetches `moov`. In `egress_ended`, `fileResults[0].location` says `https://` even when the S3
  endpoint is `http://`, while `filename` carries the exact S3 object key (`egress/...`): the server
  checks only `location != ""` and `size > 0` to recognize a finished file and reads by its own known
  object key, never by fetching `location` verbatim. `BlobService::register_server_object` takes up
  to 4 GiB (keeping the 100 MiB general upload cap unchanged), streams the object once for SHA-256 and
  media type in a dedicated worker outside the job sweeper (which runs one job at a time inside an open
  transaction), then inserts the blob and sets `ready` in one short transaction. No viewer tuples are
  written on the blob so general blob routes refuse it; only the recording route issues a signed link.
  The worker claims one `processing` row with a 15-minute lease and reads for at most 12 minutes. It
  tries five times, then the row moves to `failed`; a missing or invalid file fails at once. A row
  deleted while `processing` leaves its key in `meeting_recording_orphan_keys`, and the worker deletes
  that file once no blob uses the key and no recording still owns it. A `failed` recording owns its key
  for 24 hours after it ended, so the worker waits for that. The daily job deletes the file of a recording
  that had `failed` before it was deleted.
  The player requests a fresh signed link when one expires and resumes at the same second. Deleting a
  recording, meeting, or organization schedules object deletion; a daily job removes `egress/` files
  older than 24 hours that belong to no blob and no running recording, as well as unreferenced recording
  blobs (cascades also delete pending removal rows). Before starting, the server enforces a per-org
  storage limit with a default. Recordings are in the staging object copy, not the PostgreSQL dump
  (`docs/staging.md`, "Object copy to a second bucket"): with the destination set in `staging.env`, the
  copy takes `egress/` objects as it takes `blobs/`, in parts above 5 GiB. With it unset, no recording
  is copied off the VM.
  The SeaweedFS `Write:<bucket>/egress/*` permission permits PUT/multipart and DELETE under
  `egress/*` (no READ/LIST/Admin and no access outside `egress/*`).
- **Who watches.** Follows the in-meeting chat rule: a `meeting_participant_sessions` record for that
  recording's session, not rejected, still on the meeting and in the organization. Invited and absent
  users have access; someone first invited in a later occurrence does not see an earlier occurrence's
  recording; someone never admitted from the lobby has no access; the host sees all. The same rule
  filters the list and the `meeting.recording_ready` event and is checked on every download link request.
- **Who controls.** The host starts, stops, and deletes recordings. Organization admins who are not in
  the meeting get `404`, matching meeting access. Guests in the meeting may watch. Calls
  (`kind = 'call'`), inside or across organizations, return `409` in the first version because calls have
  no participant session records.
- **Consent.** A consent notice with Stay and Leave and a red REC indicator with elapsed time sit inside
  the fullscreen container. Shown once per recording and browser tab: on start, before late joiners
  connect microphone and camera (directly or from the lobby), and after a reconnect if missed. The
  client reads recording state from the meeting payload, realtime events, and LiveKit's room recording
  flag. When a full reconnect begins, the page turns microphone, camera and screen share off unless its
  consent check allows them, and brings microphone and camera back after the check. During a full
  reconnect the page publishes no track. Devices that the check allows go out right after it, and a running
  screen share goes on without a new choice of window. Start, stop, and delete are audited. `PUT .../recordings/{recordingId}/consent` with
  `connectionId`, `decision` (`stay` or `withdraw`) and `revision` stores the caller's own answer for one
  of their connections and returns the answer that holds for it. The client counts `revision` per connection
  from 1, and a repeated or older revision changes nothing. The limits on answers and connections refuse
  a `stay`, never a `withdraw`: above a limit, one that has no `stay` to end is answered but not stored.
  A `withdraw` that is answered without being stored has no stored time, so its `decidedAt` is the time of
  the answer.
  A start may carry the host's `connectionId`, which stores that the host stays. Devices stay on while the
  recording notice is open, and the person is not in the recording until they choose Stay. In the moment of Leave
  everything stops sending. Whoever joins, reloads the page or comes back is asked before a device is on. This holds
  for a recording with `isOptIn` `true` on `activeRecording` and in `meeting.recording_changed`. With `false`, or
  while nothing has given the value, microphone, camera and screen share stop sending in the moment the notice
  opens. They then stay off until Stay, also when `true` comes later. Whoever stays is recorded until they leave or
  the recording ends. When the page can not confirm that an answer was stored, it says so and offers another try.
  `isConsentEnforced` on `activeRecording` and in
  `meeting.recording_changed` is `false` for every recording, and a page that gets `false` offers no "Withdraw
  consent". This server still takes a `withdraw` from a page that was opened before the value changed: it stores
  one for a recording of `rust`, and answers one for a recording of Egress with
  `409 recording_withdrawal_not_supported`. The rest of this point is for such a page, which got `true` from an
  earlier server. After a press on "Withdraw consent", sending waits until the server has stored a withdrawal:
  microphone, camera and screen share stay on and send nothing, and go on by themselves with the answer, or when
  that recording ends. When the server
  refuses the withdrawal, for whatever reason, or a try does not reach it, the page turns the three off. Sending stays
  off until the server has stored a withdrawal or a new Stay, that recording has ended, the person is on another
  connection, or has left, and the page says so. Turning the devices off also takes back a device that is still on its
  way on. A device whose track the browser does not send again after such a wait is turned off, and the page names it.
  A withdrawal without an answer goes on after the person is on another connection. The page waits longer from one try
  to the next, 30 seconds at most, until the server has stored it or turned it down, that recording has ended or the
  person has left. It changes nothing on the new connection.
- **Recorder setting.** `ACHILLES_RECORDING_BACKEND` chooses who makes a new recording: `egress`
  (default) is the method above, `rust` is Achilles' own recorder, a program outside the server that
  finds its work in the database. A `rust` start answers `starting` without a call to Egress. It has
  the same rights, audit line and storage limit, and is also refused with `503`
  `recording_queue_full` while too much of earlier recordings still waits to be put together. The
  setting needs the media plane, S3 and `ACHILLES_RECORDING_LOG_KEY`. A recording keeps the recorder
  it started with: stop, and the clean-up of a recording that hangs, follow the recording and not the
  setting. So the setting can go back to `egress` while a `rust` recording runs. Going back to an
  older server binary needs more care, see "Going back to an older server" in `docs/cutover.md`.
- **File type.** A finished recording is an MP4 or a WebM video, told by the file's first bytes. Its
  file name, `contentType` and the type in the signed link follow what was found. The storage key ends
  in `.mp4` in both cases. The first 16 KiB of the file decide: a file of another kind, and one that
  shows only sound there, is refused and made again, with a longer wait after each refusal. A
  recording of Egress is an MP4 only.
- **While a file is prepared.** A `rust` recording is `processing` after its stop while the file is
  put together, and the host may delete it then (`isDeletable`). The list gives `expectedReadyAt`, the
  time the file is expected in steps of 5 minutes, from the work ahead in the queue. It is `null` for
  other recordings and while no compose worker has been heard from for 5 minutes. In the first 5
  minutes after a stop it is given in any case, also when no worker runs. `isDelayed` says
  that making the file failed once and is tried again. `hasMissingPeople` and `hasMissingPictures`
  say that the recorder had to leave people, or pictures, out of the file.
- **API.** Start, stop, list, `GET .../{id}/download?disposition=inline|attachment`, delete, and
  `activeRecording` on meeting and join responses. The meeting detail and the join response also carry
  the boolean `isDeviceHoldRequired`: when true, the page keeps microphone, camera and screen share
  off after a reconnect until it has asked the server again. Events `meeting.recording_changed`,
  `meeting.recording_ready` and `meeting.recording_deleted`. The deleted event carries `meetingId` and
  `recordingId` and goes to the session readers, the same people who can list the recording. Off by
  default unless `ACHILLES_LIVEKIT_EGRESS_ENABLED=true` or `ACHILLES_RECORDING_BACKEND=rust`.
- **Web.** Record button for the host (under "More" on small screens), recordings in a side panel and on
  the ended meeting view, player in a dialog, and `processing` / `failed` states. While a file is
  prepared the panel says "Preparing, ready in about N minutes" or "Preparing takes longer than usual"
  and asks for the list again every minute. A recording with missing people or pictures says so in one
  sentence each, without names or reasons. The demo door plays a small bundled sample video.
- **Left out.** Recording calls, audio-only recording, pause/resume, automatic recording, participant
  requests, transcripts, trimming, sharing outside the meeting, layout selection, admin deletion, and
  automatic expiry.
- **Rollout order.** P0 adds Valkey and Egress to Compose behind `ACHILLES_LIVEKIT_EGRESS_ENABLED`,
  `livekit.yaml` Redis config from `install.sh`, and a measuring script (measured locally under
  staging's limits, then on staging); P1 adds blobs; P2 adds recording lifecycle and reconciliation
  jobs; P3 adds API routes and contract tests; P4 adds the web UI (P1 starts after in-meeting chat's
  server part merges).
- **Measuring.** 60-minute load test driven from another machine: 4 participants with 720p cameras, one
  1080p scrolling shared screen, speaker changes, light API traffic, and a second 4-person meeting for
  the final 20 minutes; stop and hash while `backup.sh` runs. Stay on 4 CPU when packet loss is at
  most 1%, p95 jitter is at most 30 ms, dropped frames are at most 2%, audible audio gaps equal 0, API
  p99 is at most 250 ms, and total memory stays under 6.5 GB with zero container swap and no OOM
  kill or restart; on the dedicated staging VM, host swap must not grow either (container
  throttling is recorded to explain any failure); otherwise move to 8 CPU. Status: the post-fix
  10-minute local run (continuous 1080p screen stream) passed the six media, API, and peak-memory
  thresholds (0.02% packet loss, 9.63 ms p95 jitter, 0% dropped frames, 0 silencedetect audio gaps,
  101.4 ms API p99, 0.88 GB peak stack memory), while the script's overall verdict was `FAIL` due
  to a +33.5 MiB host-wide swap delta on the shared dev machine under the rule then in effect;
  that run recorded neither OOM counters nor audio PTS gaps, so it is not re-scored under the
  local rule. A later 150 s local run at 2.5 CPUs and 2 encoder threads then failed on throttling
  (177 periods, 6960.8 ms, 4.6% of the run) and 2.46% duplicated frames (75/3046, above the 2.0%
  limit), freezing all 5 video tiles during Chromium decode and layout bursts. At the new
  defaults of 3.0 CPUs and 3 encoder threads, a repeat 150 s local run passed every script
  threshold (exit 0, `PASS`): 0.06% packet loss, 9.66 ms p95 jitter, 1.16% dropped frames
  (PTS 0, dup 36/3110), 0 audio gaps of at least 100 ms by both `silencedetect` and
  capped-nominal-frame PTS, 103.1 ms API p99 from the local Perl `/ready` probe, 0.73 GB peak
  stack memory for the local 6-container stack excluding the Rust server, web app, and Caddy,
  zero container swap and OOM kills, and Egress throttling down to 13 periods (164.0 ms, 0.11%);
  see Method above for the full numbers. The stack containers run with `--memory-swap` equal to
  `--memory`, so container swap is disabled by configuration and exhaustion surfaces as an OOM
  kill; audio timestamp gaps and swap must still be re-verified in the clean 60-minute local run
  and the dedicated staging run, which remain pending and decide 4 or 8 CPU. The earlier
  10-minute numbers are qualified as in Method above: its
  API p99 hit the local Perl `/ready` probe (`psql SELECT 1`), not the Rust Achilles server; its
  0.88 GB peak stack memory covers Postgres, SeaweedFS, Valkey, LiveKit, Egress, and the Perl
  probe, excluding the Rust server, web app, and Caddy; its 0% dropped frames used PTS-gap
  checks only, before visual duplicate-frame detection for `videorate` duplicates; its 9.63 ms
  p95 jitter is an interpolation inside LiveKit's <= 10 ms histogram bucket (buckets are
  1, 10, 30 ms); and its local backup check ran `pg_dump`/`pg_restore` on a one-row test table,
  not `deploy/staging/bin/backup.sh`. `--mode target` currently cannot collect remote container
  cgroups, VM swap, or LiveKit Prometheus metrics over the network, so `--mode target` returns
  `INCOMPLETE` (exit 2) until remote sampling is wired before the staging 60-minute run.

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
