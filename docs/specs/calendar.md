# Spec: Calendar and room scheduling

Feature map: `docs/features/calendar.md`

## Problem and user

Teams schedule single and recurring personal, team, and room events across time zones, book shared meeting rooms without double-booking, check teammate free/busy availability, send RSVPs or propose new times, and view schedules on desktop grids and phone agendas. Bugs in recurrence expansion, DST transitions, room-booking conflict exclusion, private-event masking, or free/busy batch limits cause double-booked rooms, broken series splits, leaked private titles, or 400 errors in the UI. This spec locks the positive, boundary, and negative rules for live Calendar and Rooms.

## Scope

- Org calendar settings, holidays, meeting rooms, and room media (`/v1/calendar/settings`, `/v1/calendar/holidays*`, `/v1/calendar/rooms*`).
- Single and recurring calendar events (`/v1/calendar/events*`): create (with optional `Idempotency-Key`), window listing, get, `PATCH`/`DELETE` across edit scopes (`this`, `following`, `all`), `remove-from-calendar` for cancelled events, RSVP (`accepted`/`tentative`/`declined`), `propose-time`, and Achilles conference attachment (`/conference`, `/conference/occurrence`).
- Teammate `POST /v1/calendar/free-busy`, `GET /v1/calendar/availability/{userId}`, `GET /v1/calendar/rooms/timeline`, and `POST /v1/calendar/rooms/availability`.
- Desktop Day/Week/Month/Rooms views and phone Agenda/Month/Rooms views.

## Not in scope

- Smart Schedule auto-booking (deferred to a later wave; currently must not forge `conference.meetingId` on event creation).
- External Google/Outlook sync, `.ics` import/export, email invites, and room approval routing enforcement (`isApprovalRequired` is stored only).
- Live video meeting controls (covered in `docs/specs/meetings.md`).

## Decisions

- Time zones must match the 597-entry case-sensitive IANA allowlist (`Asia/Jakarta` default); DST spring-forward gaps shift forward while fall-back overlaps choose the earlier instant (`jiff` compatible disambiguation).
- Room bookings serialize via `FOR NO KEY UPDATE` on `meeting_rooms` (locked in ascending UUID order on swaps) plus PostgreSQL GiST exclusion (`EXCLUDE USING gist`) so concurrent overlapping bookings always produce one `201` and one `409 room_booking_conflict` (with audit), while touching slots (`09:00–10:00` and `10:00–11:00`) both succeed.
- Recurring events support `DAILY | WEEKLY | MONTHLY | YEARLY`, `INTERVAL 1..=100`, `BYDAY`, `BYMONTHDAY`, `COUNT 1..=500`, and `UNTIL <= +5 years`; recurring room bookings must be bounded (`<= 365` occurrences, `<= 12 months`, non-overlapping).
- Guests are restricted to personal events only (no teams, rooms, other attendees, or creating conferences); hitting `/v1/calendar/rooms*` or booking a room returns `403 permission_denied` before body validation and logs `calendar.room_booking_blocked`; `/free-busy` and `/availability` return `403`.
- Private events mask to exact 5 busy-only keys `{ startAt, endAt, showAs, ownerId, ownerDisplayName }` for teammates (zero leak of title/description/location/roomId/eventId) and `{ visibility: "hidden", busy: [] }` for non-teammates/other orgs.

## Design

- Kind: `existing pattern`: the live `/calendar` Day/Week/Month/Rooms views, `CalendarPhoneAgenda` + `PhoneEventSheet`, `EventFormModal`, `QuickCreateForm`, and Admin Calendar Settings/Holidays/Rooms sections in `apps/web/src/modules/calendar/` and `apps/web/src/modules/admin/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | Member creates a weekly recurring event with a room, edits one occurrence (`editScope: "this"`) to a new time, and cancels another occurrence → the edited occurrence moves cleanly with updated room hold, the cancelled occurrence shows strikethrough until removed per user, and other occurrences keep their original schedule | verify |
| E2 | positive | Invited attendee answers `POST .../rsvp` (`accepted`/`tentative`/`declined`) or `POST .../propose-time`, and after organizer cancels an event, Attendee A calls `POST .../remove-from-calendar` → RSVP persists, `remove-from-calendar` hides the cancelled event for Attendee A only (idempotent `204`) while organizer and Attendee B still see it | verify |
| E3 | positive | On a 6-week series with occurrence 2 moved and occurrence 4 cancelled (tombstone), organizer edits with `editScope: "all"` vs `editScope: "following"` at occurrence 3 → `all` resets live exception 2, keeps valid tombstone 4, and rebuilds room holds atomically; `following` caps the old series, creates a new master with its own fresh Achilles meeting, re-parents valid tombstones, and clears old holds/RSVPs `>= K[2]` | test |
| E4 | positive | Weekly series in `America/New_York` crosses DST spring-forward (`02:30` on 2026-03-08) and fall-back (`01:30` on 2026-11-01) → gap shifts forward to `03:30 EDT` (`07:30Z`) while keeping `startLocal: 02:30`; overlap picks earlier instant `01:30 EDT` (`05:30Z`) | test |
| E5 | positive | User A moves Event 1 Room X → Y concurrently while User B moves Event 2 Room Y → X, or two calls hit `POST .../conference/occurrence` on a virtual occurrence simultaneously → ascending room-UUID lock order + tx retry resolves the swap without deadlock `500`, and both conference calls return `200` naming the single created exception and meeting | test |
| E6 | boundary | Member submits exact valid limits (200-char title, 4000-char description, 100 attendees, `durationMinutes: 10080`, 366-day all-day, `FREQ=DAILY;COUNT=500`, `reminderMinutes: 40320`, `93 * 86400 s` query window) → all succeed; exceeding any bound by 1 (e.g., 201 chars, 101 attendees, `93 d + 1 ms`, `COUNT=501`, `UNTIL > +5 y`) returns `400 invalid_request` (`out_of_range`) | test |
| E7 | boundary | Two members concurrently book the same room for overlapping `[09:00, 10:00)` vs touching `[09:00, 10:00)` and `[10:00, 11:00)` → overlapping returns one `201` and one `409 room_booking_conflict` (with audit row); touching slots both return `201` | test |
| E8 | boundary | Admin attaches 10 valid magic-byte-verified room photos/videos (`<= 10 MiB` image / `<= 25 MiB` video, thumbnail `<= 256 KiB`) → 10th succeeds (`201`, `position: 9`), 11th returns `409 room_media_limit_reached`, spoofed MIME returns `415 unsupported_media_type`, oversize returns `413 payload_too_large` | test |
| E9 | boundary | Phone viewport opens Calendar → renders `Agenda` (`CalendarPhoneAgenda` + `PhoneWeekStrip` + `PhoneEventSheet`) and `Month` (plus `Rooms` for non-guests); desktop `Day` view coerces to `Agenda`, and guest switching to `Rooms` coerces to `Week` | verify |
| E10 | negative | Unauthenticated caller hits any `/v1/calendar/*` route → returns `401 unauthenticated` | test |
| E11 | negative | Non-attendee org admin calls `GET /v1/calendar/events/{privateOrPersonalId}`, invited attendee calls `PATCH`/`DELETE`, or organizer calls `POST .../rsvp` or `POST .../propose-time` → invisible event returns `404 not_found`, attendee write returns `403 permission_denied`, organizer RSVP/propose returns `409 conflict` | test |
| E12 | negative | Teammate calls `POST /v1/calendar/free-busy` for a peer with a `private` busy event, a `free` event, and a cancelled event; non-teammate or Org B caller queries the same user → teammate receives exact 5 busy-only keys for the private busy event (no title/room/eventId leak); non-teammate/Org B receives `{ visibility: "hidden", busy: [] }` and `/availability` returns `"unknown"` | test |
| E13 | negative | Org A user creates an event with Org B's `roomId`/`attendeeIds` or reads Org B's room/event → `400 invalid_request` on `/roomId` or `/attendeeIds/0` (create) and `404 not_found` (get) | test |
| E14 | negative | Guest calls `/v1/calendar/rooms*` (including unrouted subpaths), books a room (even with invalid title/timing), calls `/free-busy` or `/availability/{self}`, or calls `DELETE .../conference` on another user's/nonexistent event → returns `403 permission_denied` (writing `calendar.room_booking_blocked` audit on room attempts before validation) | test |
| E15 | negative | Caller sends lowercase/unlisted timezone (`"asia/jakarta"`, `"GMT+7"`), `durationMinutes: 0`, `isAllDay: true` + `startLocal`, `endOn < startOn`, `FREQ=HOURLY`, `DTSTART` not matching RRULE (`start_not_in_rule`), unbounded recurring room (`room_series_unbounded`), >365 or >12-month recurring room (`out_of_range`), or overlapping recurring room (`overlapping_occurrences`) → returns `400 invalid_request` | test |
| E16 | negative | Caller sends `null` on required fields (`title: null`, `layer: null`, `isAllDay: null`, `attendeeIds: null`), unknown JSON fields, client-forged `conference.meetingId` on create, `Idempotency-Key` with different payload, `remove-from-calendar` on a live event, or `PATCH`/`RSVP` on a cancelled event → returns `400 invalid_request` or `409 conflict` | test |
| E17 | negative | Organizer cancels an event (`DELETE`) concurrently with an attendee submitting `POST .../rsvp` or organizer submitting `PATCH` → row locks serialize them so loser sees `cancelled_at IS NOT NULL` and returns `409 conflict` (or `204` for duplicate cancel) | test |
| E18 | negative | Organizer moves a recurring room series (`following` or `all`) to a new time that clashes on a later week and calls `POST /v1/calendar/rooms/availability` without `rrule` → availability check must evaluate the **new** requested time/duration across tail occurrences (not stale stored times) so clashes report `isAvailable: false` before `PATCH` | test |
| E19 | negative | Web UI loads Day/Week/EventForm for a team with >50 teammates, an event with 51–100 attendees, or an all-day event spanning 94–366 days → client chunks or caps `/v1/calendar/free-busy` to `<= 50` users and `<= 93` days instead of failing with HTTP `400` | test |
| E20 | boundary | Org with hundreds of recurring series or a `FREQ=DAILY` series from 2000 targeted at `2099-12-30` runs `GET /v1/calendar/events`, `POST /v1/calendar/free-busy`, or `PATCH`/`RSVP` → RRULE index/cap skips without O(years) scans under `FOR UPDATE`, event/free-busy window queries filter exceptions/RSVPs by window and avoid expanding shared masters N times, and room bookings cannot be squatted permanently without admin/deactivation recovery | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E10, E11, E12, E13, E14 |
| Bad input: empty, too long, missing, null | E6, E8, E15, E16 |
| Same moment: twice, or two people at once | E5, E7, E17 |
| Data loss: erased, half done, not undoable | E1, E2, E3, E4 |
| Load: a tenant with 100,000 of these | E6, E19, E20 |

## Limits

- Request body limit: `32 KiB` on `/v1/calendar/events*`, `16 KiB` on all other calendar routes (`413`).
- Event fields: title `1..=200`, description `<= 4000`, location `<= 200`, attendees `<= 100` (101 with organizer), `conference` JSON `<= 2048 B`, `reminderMinutes` `0..=40320`.
- Timing: timed `durationMinutes` `1..=10080` (7 days), years `2000..=2099`; all-day span `<= 366` inclusive days; IANA timezone from 597-entry allowlist (`Asia/Jakarta` default).
- RRULE: `1..=500` chars, `INTERVAL 1..=100`, `COUNT 1..=500`, `UNTIL <= +5 years`; with room: bounded (`COUNT`/`UNTIL`), `<= 365` occurrences, `<= 12 months`, non-overlapping.
- Room media: max `10` items/room (`409 room_media_limit_reached`), images `<= 10 MiB` (`jpeg/png/webp`), videos `<= 25 MiB` (`mp4/webm`), thumbnail `<= 256 KiB`.
- Query windows & pagination: `[fromAt, toAt)` max `93 days`; events/timeline/rooms/holidays default `limit = 50`, max `200` (clamped); room media default `20`, max `50`; `free-busy` `1..=50` `userIds`.

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
