-- W3-5: meetings on the LiveKit media plane (docs/calendar-meetings.md "Meetings").

-- One row per meeting. org_id is NULL only for a cross-org call (W3-8); host_org_id always names the
-- host's org, so scheduled jobs and the host FK have an org even then.
-- status: idle (no room yet, or a scheduled meeting between sessions), live (a session is running),
-- ended (an instant meeting or a call is over; it never runs again).
-- reap_epoch: bumped under this row's lock every time a meetings.reap job is scheduled. The job's
-- dedupe key carries it, so a reschedule always inserts a new key and never waits on a running job.
CREATE TABLE meetings (
    id uuid PRIMARY KEY,
    org_id uuid NULL REFERENCES organizations (id) ON DELETE CASCADE,
    host_org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    host_user_id uuid NOT NULL,
    kind text NOT NULL,
    status text NOT NULL DEFAULT 'idle',
    title text NOT NULL,
    -- No FK until the calendar tables exist (W3-1); W3-4 links it.
    calendar_event_id uuid NULL,
    conversation_id uuid NULL REFERENCES conversations (id) ON DELETE SET NULL,
    is_lobby_enabled boolean NOT NULL DEFAULT false,
    is_locked boolean NOT NULL DEFAULT false,
    livekit_room_name text NOT NULL,
    started_at timestamptz NULL,
    empty_since timestamptz NULL,
    ended_at timestamptz NULL,
    end_reason text NULL,
    reap_epoch integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT fk_meetings_host FOREIGN KEY (host_org_id, host_user_id)
        REFERENCES org_members (org_id, user_id) ON DELETE CASCADE,
    CONSTRAINT uq_meetings_livekit_room_name UNIQUE (livekit_room_name),
    CONSTRAINT ck_meetings_kind CHECK (kind IN ('scheduled', 'instant', 'call')),
    CONSTRAINT ck_meetings_status CHECK (status IN ('idle', 'live', 'ended')),
    CONSTRAINT ck_meetings_title CHECK (char_length(title) BETWEEN 1 AND 200),
    CONSTRAINT ck_meetings_room_name CHECK (char_length(livekit_room_name) BETWEEN 1 AND 128),
    CONSTRAINT ck_meetings_end_reason
        CHECK (end_reason IS NULL OR end_reason IN ('empty', 'max_duration', 'host_ended')),
    CONSTRAINT ck_meetings_org_by_kind CHECK (org_id IS NOT NULL OR kind = 'call'),
    CONSTRAINT ck_meetings_host_org CHECK (org_id IS NULL OR org_id = host_org_id),
    CONSTRAINT ck_meetings_ended CHECK ((status = 'ended') = (ended_at IS NOT NULL)),
    CONSTRAINT ck_meetings_end_reason_when_ended CHECK (end_reason IS NULL OR status = 'ended'),
    CONSTRAINT ck_meetings_live_started CHECK (status <> 'live' OR started_at IS NOT NULL),
    CONSTRAINT ck_meetings_reap_epoch CHECK (reap_epoch >= 0)
);

CREATE INDEX idx_meetings_conversation_id ON meetings (conversation_id) WHERE conversation_id IS NOT NULL;

-- One row per person per meeting. participant_org_id is the person's own org, which differs from
-- meetings.org_id only on a cross-org call; the FK keeps every row a membership of that org.
-- The LiveKit identity is this row's id. livekit_sid and connected_at are set together by the
-- participant_joined webhook and cleared together by participant_left (same sid only).
CREATE TABLE meeting_participants (
    id uuid PRIMARY KEY,
    meeting_id uuid NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    participant_org_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role text NOT NULL,
    admission_state text NOT NULL DEFAULT 'admitted',
    livekit_sid text NULL,
    connected_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT fk_meeting_participants_member FOREIGN KEY (participant_org_id, user_id)
        REFERENCES org_members (org_id, user_id) ON DELETE CASCADE,
    CONSTRAINT uq_meeting_participants_meeting_id_participant_org_id_user_id
        UNIQUE (meeting_id, participant_org_id, user_id),
    CONSTRAINT ck_meeting_participants_role CHECK (role IN ('host', 'participant')),
    CONSTRAINT ck_meeting_participants_admission_state
        CHECK (admission_state IN ('admitted', 'waiting', 'rejected')),
    CONSTRAINT ck_meeting_participants_sid CHECK (livekit_sid IS NULL OR char_length(livekit_sid) BETWEEN 1 AND 128),
    CONSTRAINT ck_meeting_participants_connection CHECK ((livekit_sid IS NULL) = (connected_at IS NULL))
);

CREATE INDEX idx_meeting_participants_participant_org_id_user_id
    ON meeting_participants (participant_org_id, user_id, meeting_id);
CREATE INDEX idx_meeting_participants_meeting_id_connected
    ON meeting_participants (meeting_id) WHERE connected_at IS NOT NULL;

-- LiveKit webhook event ids already handled, so a retried delivery changes nothing. Not tenant data:
-- an event is recorded before it is matched to a meeting. Rows older than a day are pruned.
CREATE TABLE livekit_webhook_events (
    event_id text PRIMARY KEY,
    received_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_livekit_webhook_events_event_id CHECK (char_length(event_id) BETWEEN 1 AND 200)
);

CREATE INDEX idx_livekit_webhook_events_received_at ON livekit_webhook_events (received_at);
