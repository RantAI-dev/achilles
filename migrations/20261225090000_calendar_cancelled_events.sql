-- A cancelled event stays on its organizer's and attendees' calendars until each person removes it
-- (docs/calendar-meetings.md "Calendar").

-- Who cancelled the row. No foreign key: a composite (org_id, user_id) key cannot SET NULL because
-- org_id is NOT NULL, and the name is read with a LEFT JOIN on users. Only the organizer could cancel
-- before this column existed, so earlier cancellations get the organizer.
ALTER TABLE calendar_events ADD COLUMN cancelled_by_id uuid NULL;

UPDATE calendar_events SET cancelled_by_id = organizer_id WHERE cancelled_at IS NOT NULL;

-- The list reads cancelled rows in a range; the existing range indexes cover live rows only.
CREATE INDEX idx_calendar_events_org_id_sort_at_cancelled
    ON calendar_events (org_id, sort_at)
    WHERE cancelled_at IS NOT NULL;

-- One row per person who removed a cancelled event (a single event, a series master or one
-- cancelled occurrence) from their own calendar.
CREATE TABLE calendar_event_removals (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL,
    event_id uuid NOT NULL,
    user_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_calendar_event_removals_event_id_user_id UNIQUE (event_id, user_id),
    CONSTRAINT fk_calendar_event_removals_event
        FOREIGN KEY (org_id, event_id) REFERENCES calendar_events (org_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_calendar_event_removals_member
        FOREIGN KEY (org_id, user_id) REFERENCES org_members (org_id, user_id) ON DELETE CASCADE
);

CREATE INDEX idx_calendar_event_removals_org_id_user_id
    ON calendar_event_removals (org_id, user_id, event_id);

-- A cancelled occurrence (tombstone) now carries its master's attendees, so the people invited to the
-- series still see the cancelled slot. Copy them onto tombstones cancelled before this migration.
INSERT INTO calendar_event_attendees (id, org_id, event_id, user_id, rsvp, created_at, updated_at)
SELECT gen_random_uuid(), t.org_id, t.id, a.user_id, a.rsvp, now(), now()
FROM calendar_events t
JOIN calendar_event_attendees a ON a.org_id = t.org_id AND a.event_id = t.series_id
WHERE t.series_id IS NOT NULL
  AND t.cancelled_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM calendar_event_attendees x WHERE x.event_id = t.id);
