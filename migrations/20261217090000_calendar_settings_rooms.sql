-- Calendar settings, holidays and meeting rooms per organization (docs/calendar-meetings.md
-- "Calendar"). Events, attendees and room bookings come in a later migration; they reference
-- meeting_rooms through (org_id, id), so a booking can never point at another org's room.

-- One row per org, written on the first change; an org without a row reads the defaults the
-- calendar service holds. work_days is a bitmask with bit 0 = Monday and the hours are minutes from
-- local midnight, exactly as org_members.work_days and work_start_min/work_end_min.
CREATE TABLE org_calendar_settings (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    work_days smallint NOT NULL,
    work_start_min smallint NOT NULL,
    work_end_min smallint NOT NULL,
    week_starts_on text NOT NULL,
    -- Checked against the allowlist in achilles-contacts by the service; the length check is the
    -- last line of defence.
    default_time_zone text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_org_calendar_settings_org_id UNIQUE (org_id),
    CONSTRAINT ck_org_calendar_settings_working_hours CHECK (
        work_days BETWEEN 1 AND 127
        AND work_start_min >= 0
        AND work_start_min < work_end_min
        AND work_end_min <= 1440
    ),
    CONSTRAINT ck_org_calendar_settings_week_starts_on CHECK (week_starts_on IN ('monday', 'sunday')),
    CONSTRAINT ck_org_calendar_settings_default_time_zone
        CHECK (char_length(default_time_zone) BETWEEN 1 AND 64)
);

-- At most one holiday per day per org.
CREATE TABLE org_holidays (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    occurs_on date NOT NULL,
    name text NOT NULL,
    kind text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_org_holidays_org_id_id UNIQUE (org_id, id),
    CONSTRAINT uq_org_holidays_org_id_occurs_on UNIQUE (org_id, occurs_on),
    CONSTRAINT ck_org_holidays_name CHECK (char_length(name) BETWEEN 1 AND 120),
    CONSTRAINT ck_org_holidays_kind CHECK (kind IN ('public', 'company'))
);

-- Rooms are archived, never deleted: events and bookings will keep pointing at them. An archived
-- room frees its name for a new active room.
CREATE TABLE meeting_rooms (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    name text NOT NULL,
    floor text NOT NULL DEFAULT '',
    capacity integer NOT NULL,
    equipment text[] NOT NULL DEFAULT '{}'::text[],
    color text NOT NULL DEFAULT 'blue',
    -- Stored and returned only; approval routing is a later ticket.
    approval_required boolean NOT NULL DEFAULT false,
    notes text NOT NULL DEFAULT '',
    archived_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_meeting_rooms_org_id_id UNIQUE (org_id, id),
    CONSTRAINT ck_meeting_rooms_name CHECK (char_length(name) BETWEEN 1 AND 120),
    CONSTRAINT ck_meeting_rooms_floor CHECK (char_length(floor) <= 80),
    CONSTRAINT ck_meeting_rooms_capacity CHECK (capacity BETWEEN 1 AND 1000),
    CONSTRAINT ck_meeting_rooms_equipment
        CHECK (cardinality(equipment) <= 20 AND array_position(equipment, NULL) IS NULL),
    CONSTRAINT ck_meeting_rooms_color CHECK (color IN ('blue', 'emerald', 'amber', 'sky')),
    CONSTRAINT ck_meeting_rooms_notes CHECK (char_length(notes) <= 500)
);

CREATE UNIQUE INDEX uq_meeting_rooms_org_id_lower_name ON meeting_rooms (org_id, lower(name))
    WHERE archived_at IS NULL;
