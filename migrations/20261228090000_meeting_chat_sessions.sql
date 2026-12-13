-- Chat inside a meeting (docs/calendar-meetings.md "Chat inside a meeting"): numbered sessions, who may
-- read each session, and the messages.

-- The foreign keys below lock these two tables anyway. Taking them before meetings is the order a member's
-- deactivation uses, so the two cannot deadlock.
LOCK TABLE organizations, org_members IN SHARE ROW EXCLUSIVE MODE;

-- session_number: 0 until the meeting first goes live, then one more on every idle to live change. It
-- never goes down, also not when the media room could not be made.
-- session_opened_at: the started_at of the session that session_number counts. A live meeting where the
-- two differ was started by a server version that does not know sessions; the current one counts it
-- the next time it touches the meeting. No CHECK ties the two: the previous server version still writes
-- started_at alone, and must not fail.
-- is_chat_enabled: the host's switch. It stays as it is between sessions, like the lobby.
-- NOT VALID skips scanning the existing rows under this lock: all of them are 0, so they pass.
ALTER TABLE meetings
    ADD COLUMN session_number integer NOT NULL DEFAULT 0,
    ADD COLUMN session_opened_at timestamptz NULL,
    ADD COLUMN is_chat_enabled boolean NOT NULL DEFAULT true,
    ADD CONSTRAINT ck_meetings_session_number CHECK (session_number >= 0) NOT VALID;

-- One row per person per session they may read. Written only with the participant row's admission state,
-- and gone with that row, so a person who is removed and added again starts with nothing.
-- joined_at: the first time the person connected in that session; null for someone who never did.
CREATE TABLE meeting_participant_sessions (
    meeting_id uuid NOT NULL,
    participant_org_id uuid NOT NULL,
    user_id uuid NOT NULL,
    session_number integer NOT NULL,
    joined_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_meeting_participant_sessions
        PRIMARY KEY (meeting_id, participant_org_id, user_id, session_number),
    CONSTRAINT fk_meeting_participant_sessions_participant
        FOREIGN KEY (meeting_id, participant_org_id, user_id)
        REFERENCES meeting_participants (meeting_id, participant_org_id, user_id) ON DELETE CASCADE,
    CONSTRAINT ck_meeting_participant_sessions_session_number CHECK (session_number > 0)
);

-- The last seq of a meeting's messages, across all its sessions. The first send makes the row.
CREATE TABLE meeting_message_counters (
    meeting_id uuid PRIMARY KEY REFERENCES meetings (id) ON DELETE CASCADE,
    last_seq bigint NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_meeting_message_counters_last_seq CHECK (last_seq >= 0)
) WITH (fillfactor = 70);

-- seq is contiguous from 1 per meeting. client_msg_id is the sender's Idempotency-Key and request_hash
-- the sha256 of the canonical request it was first sent with, as in messages. org_id is the meeting's
-- org and the sender's: a cross-org call has no meeting chat, its messages go to its conversation.
CREATE TABLE meeting_messages (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    meeting_id uuid NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    session_number integer NOT NULL,
    seq bigint NOT NULL,
    sender_id uuid NOT NULL,
    client_msg_id text NOT NULL,
    request_hash bytea NOT NULL,
    body text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT fk_meeting_messages_sender FOREIGN KEY (org_id, sender_id)
        REFERENCES org_members (org_id, user_id) ON DELETE CASCADE,
    CONSTRAINT uq_meeting_messages_meeting_id_seq UNIQUE (meeting_id, seq),
    CONSTRAINT uq_meeting_messages_meeting_id_sender_id_client_msg_id
        UNIQUE (meeting_id, sender_id, client_msg_id),
    CONSTRAINT ck_meeting_messages_session_number CHECK (session_number > 0),
    CONSTRAINT ck_meeting_messages_seq CHECK (seq > 0),
    CONSTRAINT ck_meeting_messages_client_msg_id CHECK (client_msg_id ~ '^[A-Za-z0-9._-]{1,128}$'),
    CONSTRAINT ck_meeting_messages_request_hash CHECK (octet_length(request_hash) = 32),
    CONSTRAINT ck_meeting_messages_body CHECK (char_length(body) BETWEEN 1 AND 4000)
);

-- Meetings that are live now are in their first session. Calls count sessions but record nobody: their
-- text goes to the conversation.
UPDATE meetings SET session_number = 1, session_opened_at = started_at WHERE status = 'live';

INSERT INTO meeting_participant_sessions
    (meeting_id, participant_org_id, user_id, session_number, joined_at)
SELECT mp.meeting_id, mp.participant_org_id, mp.user_id, m.session_number, mp.connected_at
FROM meeting_participants mp
JOIN meetings m ON m.id = mp.meeting_id
WHERE m.status = 'live' AND m.kind <> 'call' AND mp.admission_state = 'admitted';
