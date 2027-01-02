# Spec: Calendar and room scheduling

Feature map: `docs/features/calendar.md`

## Problem and user

Teams schedule single and recurring personal, team, and room events across time zones, book shared meeting rooms without double-booking, check teammate free/busy availability, send RSVPs or propose new times, and view schedules on desktop grids and phone agendas. Mistakes in recurrence expansion, DST transitions, room-booking conflicts, private-event masking, or free/busy limits can double-book rooms, break series edits, leak private titles, or refuse valid requests in the UI. This spec locks the positive, boundary, and negative rules for live Calendar and Rooms.

## Scope

- Org calendar settings, holidays, meeting rooms, and room media (`/v1/calendar/settings`, `/v1/calendar/holidays*`, `/v1/calendar/rooms*`).
- Single and recurring calendar events (`/v1/calendar/events*`): create (with optional `Idempotency-Key`), window listing, get, `PATCH`/`DELETE` across edit scopes (`this`, `following`, `all`), `remove-from-calendar` for cancelled events, RSVP (`accepted`/`tentative`/`declined`), `propose-time`, and Achilles conference attachment (`/conference`, `/conference/occurrence`).
- Teammate `POST /v1/calendar/free-busy`, `GET /v1/calendar/availability/{userId}`, `GET /v1/calendar/rooms/timeline`, and `POST /v1/calendar/rooms/availability`.
- Desktop Day/Week/Month/Rooms views and phone Agenda/Month/Rooms views.

## Not in scope

- Smart Schedule auto-booking (a later wave).
- External Google/Outlook sync, `.ics` import/export, email invites, and room approval routing enforcement (`isApprovalRequired` is stored only).
- Live video meeting controls (covered in `docs/specs/meetings.md`).

## Decisions

- Time zones must match the 597-entry case-sensitive IANA allowlist (`Asia/Jakarta` default); DST spring-forward gaps shift forward while fall-back overlaps choose the earlier instant.
- Two overlapping room bookings produce one `201` and one `409 room_booking_conflict` with one `calendar.room_booking_conflict` audit entry, while touching slots (`09:00–10:00` and `10:00–11:00`) both succeed.
- Recurring events support `DAILY | WEEKLY | MONTHLY | YEARLY`, `INTERVAL 1..=100`, `BYDAY`, `BYMONTHDAY`, `COUNT 1..=500`, and `UNTIL <= +5 years`; recurring room bookings must be bounded (`<= 365` occurrences, `<= 12 months`, non-overlapping).
- Guests are restricted to personal events only (no teams, rooms, other attendees, or creating conferences); hitting `/v1/calendar/rooms*` or booking a room returns `403 permission_denied` before body validation and logs `calendar.room_booking_blocked`; `/free-busy` and `/availability` return `403`.
- In free/busy, private busy events appear masked to exact 5 keys `{ startAt, endAt, showAs, ownerId, ownerDisplayName }` for teammates (zero leak of title/description/location/roomId/eventId) and as `{ visibility: "hidden", busy: [] }` for non-teammates/other orgs; availability for an outsider returns `"unknown"`.

## Design

- Kind: `existing pattern`: the live `/calendar` Day/Week/Month/Rooms views, `CalendarPhoneAgenda` + `PhoneEventSheet`, `EventFormModal`, `QuickCreateForm`, and Admin Calendar Settings/Holidays/Rooms sections in `apps/web/src/modules/calendar/` and `apps/web/src/modules/admin/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | Member creates a weekly recurring event with a room, edits one occurrence (`editScope: "this"`) to a new time, and cancels another occurrence → the edited occurrence moves with its updated room hold, the cancelled occurrence shows strikethrough until removed per user, and other occurrences keep their original schedule | verify |
| E2 | positive | Invited attendee answers `POST .../rsvp` (`accepted`/`tentative`/`declined`) → the answer persists | verify |
| E3 | positive | The whole six-week series is retitled (`editScope: "all"`, no `instanceStart`) without changing times (occurrence 2 moved, occurrence 4 cancelled) → the move at occurrence 2 resets, cancellation 4 remains, and room holds match the resulting live slots | test |
| E4 | positive | Two weekly `America/New_York` series start at `02:30` and `01:30` local time → on 2026-03-08 the first resolves to `07:30Z` retaining `02:30` local input, and on 2026-11-01 the second resolves to `05:30Z` | test |
| E5 | boundary | Two simultaneous events occupy Rooms X and Y for the same hour; their organizers switch each event to the other's room at the same moment → both edits return `409 room_booking_conflict` and both events keep their current rooms | test |
| E6 | boundary | Member submits exact valid limits (200-char title, 4000-char description, 100 attendees, `durationMinutes: 10080`, 366-day all-day, `FREQ=DAILY;COUNT=500`, `reminderMinutes: 40320`, `93 * 86400 s` query window) → all succeed; exceeding a numeric, count, or window bound by 1 (101 attendees, `93 d + 1 ms`, `COUNT=501`, `UNTIL > +5 y`) returns `400` with `out_of_range` on that field | test |
| E7 | boundary | Two members book the same room at the same moment for overlapping `[09:00, 10:00)` vs touching `[09:00, 10:00)` and `[10:00, 11:00)` → overlapping creates return one `201`, one `409 room_booking_conflict`, and one `calendar.room_booking_conflict` audit entry; touching slots both return `201` | test |
| E8 | boundary | Admin attaches room media to one room → the 10th item succeeds (`201`, `position: 9`) and the 11th returns `409 room_media_limit_reached` | test |
| E9 | boundary | Phone viewport opens Calendar in Day → the week shows as Agenda (`CalendarPhoneAgenda` + `PhoneWeekStrip` + `PhoneEventSheet`), with Month and, for non-guests, Rooms offered; desktop opens in Day as the Day grid; a guest who selects Rooms → the Week view shows instead | verify |
| E10 | negative | Unauthenticated caller hits any `/v1/calendar/*` route → returns `401 unauthenticated` | test |
| E11 | negative | Non-attendee org admin calls `GET /v1/calendar/events/{privateOrPersonalId}` → returns `404 not_found` | test |
| E12 | negative | Teammate calls `POST /v1/calendar/free-busy` for a peer with a `private` busy event, a `free` event, and a cancelled event → the private busy event appears with exactly `{ startAt, endAt, showAs, ownerId, ownerDisplayName }` and no title, room, or eventId | test |
| E13 | negative | Org A user creates an event with Org B's `roomId` or `attendeeIds` → returns `400 invalid_request` on `/roomId` or `/attendeeIds/0` | test |
| E14 | negative | Guest calls `/v1/calendar/rooms*` (including unrouted subpaths) → `403 permission_denied` before the body is read, with one `calendar.room_booking_blocked` audit entry | test |
| E15 | negative | Caller sends lowercase/unlisted timezone (`"asia/jakarta"`, `"GMT+7"`), `durationMinutes: 0`, `isAllDay: true` + `startLocal`, `endOn < startOn`, `FREQ=HOURLY`, `DTSTART` not matching RRULE (`start_not_in_rule`), unbounded recurring room (`room_series_unbounded`), >365 or >12-month recurring room (`out_of_range`), or overlapping recurring room (`overlapping_occurrences`) → returns `400 invalid_request` | test |
| E16 | negative | Caller sends `null` on required fields (`title: null`, `layer: null`, `isAllDay: null`, `attendeeIds: null`), unknown JSON fields, or a client-forged `conference.meetingId` on create → returns `400 invalid_request` | test |
| E17 | negative | Cancellation races a valid RSVP or `PATCH` on a live single event → cancellation succeeds and releases the room; an answer or edit committed first succeeds, and one processed after cancellation returns `409 conflict` | test |
| E18 | negative | Organizer prepares to move their timed recurring room series (`following` with `instanceStart`, or `all` without it) and calls `POST /v1/calendar/rooms/availability` with `excludeEventId` set to the series, that `editScope`, and no `rrule` → the requested slot is checked at the new time, and the stored occurrences from the boundary onward (the whole series for `all`) are checked at their stored times, so a clash among them reports `isAvailable: false` before `PATCH` | test |
| E20 | boundary | A daily series that began years earlier is listed in a window far in the future (`GET /v1/calendar/events`, `POST /v1/calendar/free-busy`) → the occurrences inside the window are returned | test |
| E21 | positive | A linked six-week room series is split at occurrence 3 with a changed title and unchanged times, retaining the Achilles link → the old series ends before occurrence 3, the new series gets a fresh meeting and holds for its live slots, valid cancellation 4 stays cancelled, retained attendees inherit the series answers, and individual answers from occurrence 3 onward are cleared | test |
| E22 | boundary | Two organizer requests attach a conference to the same virtual occurrence of a series without a conference at the same moment → both return `200` naming the same saved occurrence and meeting | test |
| E23 | boundary | Member exceeds a text bound by 1 (201-char title, 4001-char description, 201-char location) → returns `400` with `invalid` on that field | test |
| E24 | boundary | Admin attaches room media with spoofed MIME → `415 unsupported_media_type` | test |
| E25 | negative | Invited attendee calls `PATCH` or `DELETE` on the event → returns `403 permission_denied` | test |
| E26 | negative | Organizer calls `POST .../rsvp` or `POST .../propose-time` on their own event → returns `409 conflict` | test |
| E27 | negative | Org A user reads Org B's room or event → returns `404 not_found` | test |
| E28 | negative | The same actor reuses an unexpired create key with a changed title → `409 conflict` | test |
| E29 | negative | The same single event is cancelled twice → both cancels return `204` | test |
| E30 | positive | An invited attendee proposes a new time (`POST .../propose-time`) → the proposal is saved and the answer stays unchanged | verify |
| E31 | positive | After the organizer cancels an event, Attendee A calls `POST .../remove-from-calendar` twice → both return `204` and only Attendee A loses the event from the calendar, while the organizer and Attendee B still see it | verify |
| E32 | negative | Non-teammate or Org B caller requests free/busy for the same peer → `{ visibility: "hidden", busy: [] }` | test |
| E33 | negative | The same outsider requests `/availability` for that peer → returns `"unknown"` | test |
| E34 | negative | Guest creates an event with a room in readable JSON and an invalid title → `403 permission_denied` and a `calendar.room_booking_blocked` entry, before field validation | test |
| E35 | negative | Guest calls `/free-busy` or `/availability/{self}` → `403 permission_denied` | test |
| E36 | negative | Guest calls `DELETE .../conference` on a missing or another user's event → `403 permission_denied` | test |
| E37 | boundary | Admin attaches room media over `10 MiB` as an image or over `25 MiB` as a video → `413 payload_too_large` | test |
| E38 | negative | Caller removes a live event from their calendar (`POST .../remove-from-calendar`) → `409 conflict` | test |
| E39 | negative | Caller patches a cancelled event → `409 conflict` | test |
| E40 | negative | Caller answers a cancelled event (`POST .../rsvp`) → `409 conflict` | test |
| E41 | negative | Event creation loses the commit reply → `503`; retrying the identical request with the same key → returns the first event without duplicating it | test |
| E42 | negative | An all-series edit clashes with another booking → the original events and holds remain unchanged | test |
| E43 | negative | Another organization removes a cancelled event from its calendar → `404 not_found` and no removal is recorded | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E10, E11, E12, E13, E14, E25, E26, E27, E32, E33, E34, E35, E36, E43 |
| Bad input: empty, too long, missing, null | E6, E8, E15, E16, E23, E24, E37 |
| Same moment: twice, or two people at once | E5, E7, E17, E22, E28, E29 |
| Data loss: erased, half done, not undoable | E1, E2, E3, E4, E21, E30, E31, E42 |
| Load: a tenant with 100,000 of these | E6, E20 |

## Limits

- Request body limit: `32 KiB` on `/v1/calendar/events*` (read by create and patch); `16 KiB` on every other calendar route (`413` beyond the limit).
- Event fields: title `1..=200`, description `<= 4000`, location `<= 200`, attendees `<= 100` (101 with organizer), `conference` JSON `<= 2048 B`, `reminderMinutes` `0..=40320`.
- Timing: timed `durationMinutes` `1..=10080` (7 days), years `2000..=2099`; all-day span `<= 366` inclusive days; IANA timezone from 597-entry allowlist (`Asia/Jakarta` default).
- RRULE: `1..=500` chars, `INTERVAL 1..=100`, `COUNT 1..=500`, `UNTIL <= +5 years`; with room: bounded (`COUNT`/`UNTIL`), `<= 365` occurrences, `<= 12 months`, non-overlapping.
- Room media: max `10` items/room (`409 room_media_limit_reached`), images `<= 10 MiB` (`jpeg/png/webp`), videos `<= 25 MiB` (`mp4/webm`), thumbnail `<= 256 KiB`.
- Query windows & pagination: `[fromAt, toAt)` max `93 days`; events/timeline/rooms/holidays default `limit = 50`, max `200` (clamped); room media default `20`, max `50`; `free-busy` `1..=50` `userIds`.

## Not built yet

Agreed, and not in the product today. The spec tools do not count these rows. Before one is built, it moves to "Examples of done" with a new E id.

| ID | Kind | Example | Will be checked by |
|---|---|---|---|
| P1 | positive | Smart schedule proposes times for a person with meeting access → succeeds and returns candidate slots | verify |
| P2 | positive | A moved recurring room series is shown as available → the whole series is checked at the proposed times before it is shown as available | test |
| P3 | positive | Viewing availability for 51 invitees or 94 days → every requested person is covered over the entire requested range | test |
| P4 | positive | The organizer of future room bookings is deactivated → future room holds are released (past and ongoing bookings stay), the events, attendees, answers, times, and conference links stay, attendees are told about the room change, and the freed slots can be booked | test |
| P5 | positive | An org admin releases another member's future room booking → only the room changes (event, attendees, answers, time, and conference link stay, attendees are told, and the slot can be booked again) and the admin gains no access to the event | test |
| P6 | positive | Opening a calendar range of a long recurring series → reads only cancellations, per-occurrence RSVPs, and changed occurrences whose original date is in the range or whose new time overlaps the range | test |

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
