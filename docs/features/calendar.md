# Calendar and room scheduling

Users schedule single and recurring personal, team, and room events across time zones, book meeting rooms without conflicts, check teammate free/busy availability, RSVP or propose times, and view schedules on desktop and phone.

- Where: Left rail > Calendar (`/calendar`) > Day, Week (Phone: Agenda), Month, or Rooms view; org working hours, holidays, and rooms under Admin > Teams & Spaces
- Shortcut: `D` Day, `W` Week, `M` Month, `R` Rooms (non-guests), `T` Today; `Arrow`/`Home`/`End`/`Enter` on grid slots
- Spec: docs/specs/calendar.md
- Flow: none yet

## Before you start

- Server running in `api` mode (`VITE_API_MODE=api`) with `calendar.events`, `calendar.recurrence`, `calendar.rsvp`, `calendar.settings`, and `calendar.notifications` capabilities plus seeded rooms and teammates.
- At least two teammates sharing a team, one non-teammate or second-org user, and one guest for privacy/room-blocking checks.

## Must be true

- Creating, moving (`this`/`following`/`all`), and cancelling recurring events preserves tombstones, adjusts room holds atomically, and handles DST spring-forward gaps and fall-back overlaps accurately (E1, E3, E4).
- Concurrent overlapping room bookings produce one `201` and one `409 room_booking_conflict` while touching slots and concurrent room swaps succeed without deadlock (E5, E7).
- Private events mask to exact 5 busy-only keys for teammates and `hidden` for non-teammates/other orgs; guests are blocked from rooms (`403` + `calendar.room_booking_blocked` audit), free/busy, and availability (E10, E11, E12, E13, E14).
- RRULE, timezone allowlist, field bounds, null/unknown-field rejection, room media cap (`10` items / MIME sniffing / size limits), and cancel-vs-RSVP concurrency hold strictly (E6, E8, E15, E16, E17).
- Attendee RSVP, propose-time, and per-user `remove-from-calendar` on cancelled events work cleanly across desktop and phone Agenda views (E2, E9).
- Large teams (>50 teammates), large all-day ranges (>93 days), and room-availability checks on moved series work without 400 errors or false-available results (E18, E19, E20).

## Must be fast

- Calendar window fetch (`<= 93 days`), room timeline, and free/busy return within 1 s locally; RRULE edits must not scan O(years) under `FOR UPDATE` row locks (E20).

## States to capture

- Desktop Day/Week/Month views (working-day dimming, folded off-hours, holiday chip, secondary TZ axis), Rooms timeline with capacity/equipment filters & photo gallery, Phone Agenda + `PhoneEventSheet`, `EventPopoverBody` (organizer live, recurring scope dialog, attendee RSVP + propose-time, cancelled strikethrough + Remove button), `EventFormModal` with room conflict markers, and guest Personal-only view.

## Traps

- Main grid fetches `includeCancelled: true` (showing cancelled events with strikethrough until removed), while the sidebar mini-month omits cancelled events.
- Known bugs from code audit: Smart Schedule currently fails with 400 in live mode by sending a client `conference.meetingId`; Web UI sends unchunked >50 users / >93-day ranges to `/v1/calendar/free-busy`; `POST /v1/calendar/rooms/availability` without `rrule` checks old unmoved times for tail occurrences; member deactivation does not release future `room_bookings` and admins cannot override another member's room squat.
