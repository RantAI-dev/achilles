-- Recurring calendar events (docs/calendar-meetings.md "Calendar").
-- A series master carries `rrule`; an exception or a cancelled occurrence (a tombstone, cancelled_at
-- set) carries `series_id` and `recurrence_instance_start` instead, never both.

-- Where a series stops, so a window read finds the masters that can reach it without expanding every
-- series: the end of the last occurrence for a bounded timed series, the day after the last
-- occurrence's end_on plus one more day (any zone from UTC-12 to UTC+14) at 00:00Z for a bounded
-- all-day series, and null for a single event or a series without COUNT or UNTIL.
ALTER TABLE calendar_events ADD COLUMN recurrence_end_at timestamptz NULL;

ALTER TABLE calendar_events
    ADD CONSTRAINT ck_calendar_events_exception_no_rrule CHECK (series_id IS NULL OR rrule IS NULL),
    ADD CONSTRAINT ck_calendar_events_recurrence_end CHECK (recurrence_end_at IS NULL OR rrule IS NOT NULL);

CREATE INDEX idx_calendar_events_org_id_masters
    ON calendar_events (org_id, sort_at, recurrence_end_at)
    WHERE rrule IS NOT NULL AND cancelled_at IS NULL;

