-- RSVP, propose time and reminders on calendar events (docs/calendar-meetings.md "Calendar").

-- Minutes before an occurrence starts that its reminder fires; null means no reminder. Only a single
-- event or a series master carries it: exception rows store null and use their master's value.
-- 40320 minutes is four weeks.
ALTER TABLE calendar_events
    ADD COLUMN reminder_minutes integer NULL,
    ADD CONSTRAINT ck_calendar_events_reminder_minutes
        CHECK (reminder_minutes IS NULL OR reminder_minutes BETWEEN 0 AND 40320);

-- A time an attendee proposes for one occurrence, the same shape as on calendar_event_attendees.
ALTER TABLE calendar_event_instance_rsvps
    ADD COLUMN proposed_start_at timestamptz NULL,
    ADD COLUMN proposed_end_at timestamptz NULL,
    ADD CONSTRAINT ck_calendar_event_instance_rsvps_proposed CHECK (
        (proposed_start_at IS NULL) = (proposed_end_at IS NULL)
        AND (proposed_start_at IS NULL OR proposed_end_at > proposed_start_at)
    );

-- Free/busy and availability look up one user's per-occurrence answers across many masters.
CREATE INDEX idx_calendar_event_instance_rsvps_org_id_user_id
    ON calendar_event_instance_rsvps (org_id, user_id, event_id, instance_start);
