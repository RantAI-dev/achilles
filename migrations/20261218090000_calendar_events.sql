-- Single calendar events, attendees and room bookings (docs/calendar-meetings.md "Calendar").
-- Recurrence (rrule, series_id, recurrence_instance_start) and RSVP columns exist now and stay null
-- until the recurring-events and RSVP tickets fill them; the service refuses them meanwhile.

-- btree_gist gives uuid an equality operator class for the room_bookings exclusion constraint.
-- It is a trusted extension, so the database owner can create it without superuser.
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE calendar_events (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    organizer_id uuid NOT NULL,
    layer text NOT NULL,
    team_id uuid NULL,
    kind text NOT NULL,
    show_as text NOT NULL,
    visibility text NOT NULL,
    title text NOT NULL,
    description text NOT NULL DEFAULT '',
    location text NOT NULL DEFAULT '',
    color text NOT NULL DEFAULT 'blue',
    room_id uuid NULL,
    -- Stored and returned only; the conference hook writes it in a later ticket.
    conference jsonb NULL,
    -- Opaque until Docs lives on the server; never validated here.
    agenda_doc_id uuid NULL,
    is_all_day boolean NOT NULL,
    -- Timed events: wall-clock start in time_zone plus a duration. start_at and end_at are the
    -- instants the service computed with jiff, stored for window queries.
    start_local timestamp NULL,
    time_zone text NULL,
    duration_minutes integer NULL,
    start_at timestamptz NULL,
    end_at timestamptz NULL,
    -- All-day events: inclusive dates, projected into a zone only when read.
    start_on date NULL,
    end_on date NULL,
    -- Ordering and cursor key only: start_at for timed events, start_on at 00:00 UTC for all-day.
    sort_at timestamptz NOT NULL,
    rrule text NULL,
    series_id uuid NULL,
    recurrence_instance_start timestamptz NULL,
    cancelled_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_calendar_events_org_id_id UNIQUE (org_id, id),
    CONSTRAINT fk_calendar_events_organizer
        FOREIGN KEY (org_id, organizer_id) REFERENCES org_members (org_id, user_id) ON DELETE CASCADE,
    CONSTRAINT fk_calendar_events_team
        FOREIGN KEY (org_id, team_id) REFERENCES teams (org_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_calendar_events_room
        FOREIGN KEY (org_id, room_id) REFERENCES meeting_rooms (org_id, id),
    CONSTRAINT fk_calendar_events_series
        FOREIGN KEY (org_id, series_id) REFERENCES calendar_events (org_id, id) ON DELETE CASCADE,
    CONSTRAINT ck_calendar_events_layer CHECK (layer IN ('personal', 'team', 'rooms')),
    CONSTRAINT ck_calendar_events_kind CHECK (kind IN ('event', 'ooo')),
    CONSTRAINT ck_calendar_events_show_as CHECK (show_as IN ('busy', 'tentative', 'free', 'ooo')),
    CONSTRAINT ck_calendar_events_visibility CHECK (visibility IN ('default', 'private')),
    CONSTRAINT ck_calendar_events_color CHECK (color IN ('blue', 'emerald', 'amber', 'sky')),
    CONSTRAINT ck_calendar_events_title CHECK (char_length(title) BETWEEN 1 AND 200),
    CONSTRAINT ck_calendar_events_description CHECK (char_length(description) <= 4000),
    CONSTRAINT ck_calendar_events_location CHECK (char_length(location) <= 200),
    CONSTRAINT ck_calendar_events_conference
        CHECK (conference IS NULL OR jsonb_typeof(conference) = 'object'),
    CONSTRAINT ck_calendar_events_team_layer CHECK ((layer = 'team') = (team_id IS NOT NULL)),
    CONSTRAINT ck_calendar_events_rooms_layer CHECK (layer <> 'rooms' OR room_id IS NOT NULL),
    CONSTRAINT ck_calendar_events_rooms_private CHECK (layer <> 'rooms' OR visibility = 'default'),
    CONSTRAINT ck_calendar_events_ooo CHECK (
        (kind = 'ooo') = (show_as = 'ooo')
        AND (kind <> 'ooo' OR (layer = 'personal' AND room_id IS NULL))
    ),
    CONSTRAINT ck_calendar_events_all_day_room CHECK (NOT (is_all_day AND room_id IS NOT NULL)),
    CONSTRAINT ck_calendar_events_timing CHECK (
        (is_all_day
            AND start_on IS NOT NULL AND end_on IS NOT NULL
            AND end_on >= start_on AND end_on - start_on <= 365
            AND start_local IS NULL AND time_zone IS NULL AND duration_minutes IS NULL
            AND start_at IS NULL AND end_at IS NULL)
        OR (NOT is_all_day
            AND start_on IS NULL AND end_on IS NULL
            AND start_local IS NOT NULL AND time_zone IS NOT NULL AND duration_minutes IS NOT NULL
            AND start_at IS NOT NULL AND end_at IS NOT NULL
            AND duration_minutes BETWEEN 1 AND 10080
            AND end_at > start_at
            AND char_length(time_zone) BETWEEN 1 AND 64)
    ),
    CONSTRAINT ck_calendar_events_series
        CHECK ((series_id IS NULL) = (recurrence_instance_start IS NULL) AND series_id IS DISTINCT FROM id),
    CONSTRAINT ck_calendar_events_rrule CHECK (rrule IS NULL OR char_length(rrule) BETWEEN 1 AND 500)
);

CREATE INDEX idx_calendar_events_org_id_start_at ON calendar_events (org_id, start_at, end_at)
    WHERE NOT is_all_day AND cancelled_at IS NULL;
CREATE INDEX idx_calendar_events_org_id_start_on ON calendar_events (org_id, start_on, end_on)
    WHERE is_all_day AND cancelled_at IS NULL;
CREATE INDEX idx_calendar_events_org_id_organizer_id ON calendar_events (org_id, organizer_id);
CREATE INDEX idx_calendar_events_org_id_team_id ON calendar_events (org_id, team_id)
    WHERE team_id IS NOT NULL;
CREATE UNIQUE INDEX uq_calendar_events_org_id_series_id_instance
    ON calendar_events (org_id, series_id, recurrence_instance_start)
    WHERE series_id IS NOT NULL;

-- One row per person on an event, the organizer included (rsvp 'accepted').
CREATE TABLE calendar_event_attendees (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL,
    event_id uuid NOT NULL,
    user_id uuid NOT NULL,
    rsvp text NOT NULL DEFAULT 'needs_action',
    proposed_start_at timestamptz NULL,
    proposed_end_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_calendar_event_attendees_event_id_user_id UNIQUE (event_id, user_id),
    CONSTRAINT fk_calendar_event_attendees_event
        FOREIGN KEY (org_id, event_id) REFERENCES calendar_events (org_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_calendar_event_attendees_member
        FOREIGN KEY (org_id, user_id) REFERENCES org_members (org_id, user_id) ON DELETE CASCADE,
    CONSTRAINT ck_calendar_event_attendees_rsvp
        CHECK (rsvp IN ('needs_action', 'accepted', 'declined', 'tentative')),
    CONSTRAINT ck_calendar_event_attendees_proposed CHECK (
        (proposed_start_at IS NULL) = (proposed_end_at IS NULL)
        AND (proposed_start_at IS NULL OR proposed_end_at > proposed_start_at)
    )
);

CREATE INDEX idx_calendar_event_attendees_org_id_user_id
    ON calendar_event_attendees (org_id, user_id, event_id);

-- A person's answer for one occurrence of a recurring event. Empty until recurring events and RSVP.
CREATE TABLE calendar_event_instance_rsvps (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL,
    event_id uuid NOT NULL,
    instance_start timestamptz NOT NULL,
    user_id uuid NOT NULL,
    rsvp text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_calendar_event_instance_rsvps_event_instance_user
        UNIQUE (event_id, instance_start, user_id),
    CONSTRAINT fk_calendar_event_instance_rsvps_event
        FOREIGN KEY (org_id, event_id) REFERENCES calendar_events (org_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_calendar_event_instance_rsvps_member
        FOREIGN KEY (org_id, user_id) REFERENCES org_members (org_id, user_id) ON DELETE CASCADE,
    CONSTRAINT ck_calendar_event_instance_rsvps_rsvp
        CHECK (rsvp IN ('needs_action', 'accepted', 'declined', 'tentative'))
);

-- A room held for one event, or later for one occurrence of a recurring event. Rows exist only for
-- live events: cancelling an event deletes its holds. Room ids are unique across orgs, so the
-- exclusion constraint needs no org_id.
CREATE TABLE room_bookings (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL,
    room_id uuid NOT NULL,
    event_id uuid NOT NULL,
    -- Null for a single event; the occurrence's original start for a recurring one.
    recurrence_instance_start timestamptz NULL,
    slot tstzrange NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_room_bookings_event_id_instance
        UNIQUE NULLS NOT DISTINCT (event_id, recurrence_instance_start),
    CONSTRAINT fk_room_bookings_event
        FOREIGN KEY (org_id, event_id) REFERENCES calendar_events (org_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_room_bookings_room
        FOREIGN KEY (org_id, room_id) REFERENCES meeting_rooms (org_id, id),
    CONSTRAINT ck_room_bookings_slot CHECK (
        NOT isempty(slot) AND lower_inc(slot) AND NOT upper_inc(slot)
        AND NOT lower_inf(slot) AND NOT upper_inf(slot)
    ),
    CONSTRAINT ex_room_bookings_room_id_slot EXCLUDE USING gist (room_id WITH =, slot WITH &&)
);

CREATE INDEX idx_room_bookings_org_id_slot ON room_bookings USING gist (org_id, slot);
