# Calendar RSVP and reminder captures

Desktop 1440x900, light theme. Door 1 is the demo in the browser. Door 2 is the server on localhost:8080 (the 503 case is on localhost:8081 through port 5735).

## door1/before
- `01-chris-popover.png`: Weekly product sync popover as Chris, before. No answer buttons.
- `04-event-form.png`: New Event form, before. No Reminder select.
- `06-profile-card-chris.png`: Chris's profile card, before. No availability line, no View Calendar.

## door1/after
- `00-scheduled.png`: Weekly product sync saved on Wednesday 9 Dec, 10:00, weekly.
- `01-chris-popover-answer.png`: Chris's popover (retake 2026-12-08). Going? Accept, Maybe, Decline with Maybe pressed after "All events"; no Edit or Cancel Event. Replaced.
- `03-alex-sees-proposal.png`: Alex's popover (retake). Chris Walker · Maybe, "Proposed Wed 9 Dec, 14:00-15:00" and Use this time. Edit and Cancel Event shown to the organizer.
- `04-event-form.png`: New Event form, after. Reminder select shows "10 minutes before", Add Achilles Meeting switch.
- `05-alex-notifications-reminder.png`: older capture (Vendor call prep, 16:25 UTC). The reminder did not appear.
- `06-profile-card-chris.png`: Chris's profile card, after. Availability "Available" and View Calendar.
- `06b-view-calendar-chip.png`: retake 2026-12-09 (Jakarta). Calendar after View Calendar. The chip row "Showing Chris Walker's calendar" with Clear sits above the week header, fully visible.
- `05d-reminder-notification.png`: Alex's notifications, 30 s after saving "Design review" (Wed 9 Dec, 09:00, 1 day before) at 18:42:03 UTC on 8 Dec. The panel lists "Upcoming event, now, Design review" (the reminder was delivered within about 11 s of saving).
- `05e-reminder-opens-event.png`: Clicking that notification opens the Calendar on Design review, Wed 9 Dec 09:00-10:00 (1h), with Alex Morgan · Accepted.

## door2/before
- `01-chris-popover.png`: Chris's popover on the weekly event, before.
- `04-event-form.png`: New Event form, before.
- `06-profile-card-chris.png`: Chris's profile card as Alex, before.

## door2/after
- `01-chris-popover-answer.png`: Chris's popover with Going? Accept, Maybe, Decline and Propose new time.
- `02-answer-scope-choice.png`: Maybe on an occurrence asks This event or All events.
- `02b-after-all-events-maybe.png`: Maybe pressed after choosing All events.
- `03a-propose-form.png`: Propose new time form, prefilled for 9 Dec 10:00-11:00.
- `03b-propose-filled.png`: Propose form with 02:00 PM to 03:00 PM typed into Start and End.
- `03c-after-send.png`: Proposal sent confirmation in the popover.
- `03d-alex-sees-proposal.png`: Alex after reload, showing "Proposed Wed 9 Dec, 14:00-15:00" and Use this time.
- `04-event-form.png`: New Event form with Reminder set to 5 minutes before, Add Achilles Meeting switch off.
- `05a-alex-notifications-answer.png`: Alex's notifications: proposed time, Tentative answer, reminder.
- `05b-notification-opens-event.png`: Clicking the proposal notification opens the Calendar on the event (answer state stale until reload).
- `05c-reminder-notification.png`: Alex's notifications after 16:25. The Vendor call prep reminder is not listed.
- `06-profile-card-chris.png`: Alex's view of Chris's card, after. Availability "Available" and View Calendar.
- `05d-reminder-notification.png`: retake 2026-12-09 00:52 Jakarta (17:52 UTC). Alex's notifications list "Upcoming event, 1m, Design review".
- `05e-reminder-opens-event.png`: retake. Clicking the reminder opens the Calendar on Design review, Wed 9 Dec 00:52-01:37 (GMT+7), with Alex Morgan · Accepted.
- `06b-view-calendar-chip.png`: retake 2026-12-09 (Jakarta). Calendar after View Calendar. The chip row "Showing Chris Walker's calendar" with Clear sits above the week header, fully visible.
- `05f-popover-updates.png`: retake. Alex's popover (Product sync) shows Chris Walker · Accepted after Chris answered in a second session, with no reload.
- `07f-alex-in-meeting.png`: retake. Alex joined Launch planning with mic muted and camera off.
- `07g-chris-sees-in-meeting.png`: retake. Chris's card for Alex reads "In a meeting".
- `07a-scheduled-with-meeting.png`: Weekly event saved with Add Achilles Meeting on.
- `07b-event-popover-meeting.png`: Popover with Join Meeting.
- `07c-join-meeting.png`: Meetings module opened on the event, before joining.
- `07d-in-meeting.png`: Alex joined with camera and microphone off. The header still reads Not started.
- `07e-chris-sees-alex-in-meeting.png`: Chris's card for Alex shows "Available", not "In a meeting".

## door2-503
- `door2/after/08-503-toast.png`: Saving with Add Achilles Meeting on localhost:8081 shows "Event saved without an Achilles Meeting..." and the event stays in the calendar.
