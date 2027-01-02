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

- Creating, moving (`this`/`following`/`all`), and cancelling recurring events preserves tombstones, adjusts room holds, and handles DST spring-forward gaps and fall-back overlaps; a clashing all-series edit leaves the originals unchanged (E1, E3, E4, E21, E42).
- Concurrent overlapping room bookings produce one `201` and one `409 room_booking_conflict` with one audit entry; touching slots and concurrent conference links succeed; a two-edit room swap returns two `409` and both events keep their rooms (E5, E7, E22).
- In free/busy, private busy events appear with exact 5 busy-only keys for teammates, `hidden` for non-teammates/other orgs, and `unknown` availability for outsiders; guests are blocked from rooms (`403` + `calendar.room_booking_blocked` entry), free/busy, and availability; another organization cannot remove a cancelled event (E10, E11, E12, E13, E14, E25, E26, E27, E32, E33, E34, E35, E36, E43).
- RRULE, timezone allowlist, field bounds with `invalid` for text and `out_of_range` for numeric bounds, null/unknown-field rejection, room media cap (`10` items / MIME sniffing / size limits), same-key retry after a lost commit reply, key-reuse and cancelled-event refusals, and cancel-vs-RSVP concurrency hold (E6, E8, E15, E16, E17, E23, E24, E28, E29, E37, E38, E39, E40, E41).
- Attendee RSVP, propose-time, and per-user `remove-from-calendar` on cancelled events work across desktop and phone Agenda views (E2, E9, E30, E31).
- Room availability for a moved series without `rrule` checks the requested slot and the stored later occurrences at their stored times (E18); a long series read far in the future returns the occurrences inside the window (E20).

## Must be fast

- No limit set.

## States to capture

- Desktop Day/Week/Month views (working-day dimming, folded off-hours, holiday chip, secondary TZ axis), Rooms timeline with capacity/equipment filters & photo gallery, Phone Agenda + `PhoneEventSheet`, `EventPopoverBody` (organizer live, recurring scope dialog, attendee RSVP + propose-time, cancelled strikethrough + Remove button), `EventFormModal` with room conflict markers, and guest Personal-only view.

## Traps

- Main grid fetches `includeCancelled: true` (showing cancelled events with strikethrough until removed), while the sidebar mini-month omits cancelled events.
