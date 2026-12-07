-- W3-7: in-org calls on the meetings media plane (docs/calendar-meetings.md "Calls").

-- One row per call. A call owns one meetings row of kind 'call'; media, join tokens and the reaper
-- are the meetings code. org_id is the conversation's org (W3-8 widens this for cross-org calls).
-- is_ringing_group: false for a group above 12 active members, which starts active with no rings.
-- answered_at: the first accept, or the start of a call that never rings; null means unanswered.
-- card_message_id: the "Join call" card posted for a group that does not ring.
-- idle_epoch: bumped under this row's lock each time a calls.idle_timeout job is scheduled; the job's
-- dedupe key carries it, so a reschedule never waits on a running job (same idea as reap_epoch).
CREATE TABLE calls (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    conversation_id uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    meeting_id uuid NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    initiator_user_id uuid NOT NULL,
    media_kind text NOT NULL,
    scope text NOT NULL,
    is_ringing_group boolean NOT NULL,
    state text NOT NULL,
    end_reason text NULL,
    card_message_id uuid NULL REFERENCES messages (id) ON DELETE SET NULL,
    ring_expires_at timestamptz NULL,
    answered_at timestamptz NULL,
    ended_at timestamptz NULL,
    idle_epoch integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT fk_calls_initiator FOREIGN KEY (org_id, initiator_user_id)
        REFERENCES org_members (org_id, user_id) ON DELETE CASCADE,
    CONSTRAINT uq_calls_meeting_id UNIQUE (meeting_id),
    CONSTRAINT ck_calls_media_kind CHECK (media_kind IN ('audio', 'video')),
    CONSTRAINT ck_calls_scope CHECK (scope IN ('direct', 'group')),
    CONSTRAINT ck_calls_state CHECK (state IN ('ringing', 'active', 'ended')),
    CONSTRAINT ck_calls_end_reason CHECK (
        end_reason IS NULL OR end_reason IN (
            'completed', 'missed', 'declined', 'cancelled', 'empty', 'max_duration', 'conversation_closed'
        )
    ),
    CONSTRAINT ck_calls_ended CHECK ((state = 'ended') = (ended_at IS NOT NULL)),
    CONSTRAINT ck_calls_end_reason_when_ended CHECK ((state = 'ended') = (end_reason IS NOT NULL)),
    CONSTRAINT ck_calls_ringing_expiry CHECK (state <> 'ringing' OR ring_expires_at IS NOT NULL),
    CONSTRAINT ck_calls_active_answered CHECK (state <> 'active' OR answered_at IS NOT NULL),
    CONSTRAINT ck_calls_idle_epoch CHECK (idle_epoch >= 0)
);

-- One live call per conversation; a second caller joins it.
CREATE UNIQUE INDEX uq_calls_conversation_id_live ON calls (conversation_id) WHERE state <> 'ended';
-- GET /v1/calls/active, newest first.
CREATE INDEX idx_calls_org_id_live_created_at_id ON calls (org_id, created_at DESC, id DESC)
    WHERE state <> 'ended';

-- One row per person on a call. answered_client_id is the per-tab id of the device that accepted.
CREATE TABLE call_participants (
    id uuid PRIMARY KEY,
    call_id uuid NOT NULL REFERENCES calls (id) ON DELETE CASCADE,
    org_id uuid NOT NULL,
    user_id uuid NOT NULL,
    state text NOT NULL,
    is_silent boolean NOT NULL DEFAULT false,
    answered_client_id uuid NULL,
    joined_at timestamptz NULL,
    left_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT fk_call_participants_member FOREIGN KEY (org_id, user_id)
        REFERENCES org_members (org_id, user_id) ON DELETE CASCADE,
    CONSTRAINT uq_call_participants_call_id_org_id_user_id UNIQUE (call_id, org_id, user_id),
    CONSTRAINT ck_call_participants_state
        CHECK (state IN ('ringing', 'joined', 'declined', 'missed', 'left', 'revoked')),
    CONSTRAINT ck_call_participants_ringing_unanswered
        CHECK (state <> 'ringing' OR answered_client_id IS NULL),
    CONSTRAINT ck_call_participants_joined_answered
        CHECK (state <> 'joined' OR (answered_client_id IS NOT NULL AND joined_at IS NOT NULL))
);

CREATE INDEX idx_call_participants_org_id_user_id_live
    ON call_participants (org_id, user_id, call_id)
    WHERE state IN ('ringing', 'joined');
