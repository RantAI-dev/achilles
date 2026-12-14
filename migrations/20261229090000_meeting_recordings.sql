-- Meeting recording lifecycle tables (W3-9): one active recording per machine,
-- durable processing state, and orphan storage keys left behind by deletes.

-- Take the table locks the foreign keys need in request lock order (organizations -> meetings ->
-- blobs -> users) so concurrent transactions and deletes cannot deadlock against DDL.
LOCK TABLE organizations, meetings, blobs, users IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE meeting_recordings (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    meeting_id uuid NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    session_number integer NOT NULL,
    status text NOT NULL,
    livekit_room_name text NOT NULL,
    storage_key text NOT NULL,
    egress_id text NULL,
    started_by uuid NULL REFERENCES users (id) ON DELETE SET NULL,
    started_at timestamptz NOT NULL DEFAULT now(),
    stop_requested_at timestamptz NULL,
    recorder_left_at timestamptz NULL,
    ended_at timestamptz NULL,
    end_reason text NULL,
    duration_seconds integer NULL,
    size_bytes bigint NULL,
    blob_id uuid NULL,
    processing_attempts integer NOT NULL DEFAULT 0,
    processing_lease_until timestamptz NULL,
    processing_next_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    -- NO ACTION (not deferrable): blob.reclaim relies on SQLSTATE 23503 at statement end while an
    -- organization cascade delete still succeeds because both rows vanish in the same statement.
    CONSTRAINT fk_meeting_recordings_blob
        FOREIGN KEY (org_id, blob_id) REFERENCES blobs (org_id, id) ON DELETE NO ACTION,
    CONSTRAINT uq_meeting_recordings_storage_key UNIQUE (storage_key),
    CONSTRAINT ck_meeting_recordings_session_number CHECK (session_number > 0),
    CONSTRAINT ck_meeting_recordings_status
        CHECK (status IN ('starting', 'recording', 'stopping', 'processing', 'ready', 'failed')),
    CONSTRAINT ck_meeting_recordings_room_name
        CHECK (char_length(livekit_room_name) BETWEEN 1 AND 128),
    CONSTRAINT ck_meeting_recordings_storage_key
        CHECK (storage_key = ('egress/' || org_id::text || '/' || id::text || '.mp4')),
    CONSTRAINT ck_meeting_recordings_egress_id
        CHECK (egress_id IS NULL OR char_length(egress_id) BETWEEN 1 AND 128),
    CONSTRAINT ck_meeting_recordings_end_reason CHECK (
        end_reason IS NULL OR end_reason IN (
            'host_stopped',
            'meeting_ended',
            'max_duration',
            'max_size',
            'egress_interrupted',
            'egress_lost',
            'start_timeout',
            'processing_failed'
        )
    ),
    CONSTRAINT ck_meeting_recordings_duration_seconds
        CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
    CONSTRAINT ck_meeting_recordings_size_bytes
        CHECK (size_bytes IS NULL OR size_bytes > 0),
    CONSTRAINT ck_meeting_recordings_ready_blob
        CHECK ((status = 'ready') = (blob_id IS NOT NULL)),
    CONSTRAINT ck_meeting_recordings_ended_at
        CHECK ((status IN ('processing', 'ready', 'failed')) = (ended_at IS NOT NULL)),
    CONSTRAINT ck_meeting_recordings_end_reason_status
        CHECK ((status IN ('stopping', 'processing', 'ready', 'failed')) = (end_reason IS NOT NULL)),
    CONSTRAINT ck_meeting_recordings_processing_attempts
        CHECK (processing_attempts BETWEEN 0 AND 5)
);

-- One active recording at a time across the whole machine.
CREATE UNIQUE INDEX uq_meeting_recordings_active
    ON meeting_recordings ((1))
    WHERE status IN ('starting', 'recording', 'stopping');

CREATE UNIQUE INDEX uq_meeting_recordings_egress_id
    ON meeting_recordings (egress_id)
    WHERE egress_id IS NOT NULL;

CREATE INDEX idx_meeting_recordings_meeting_created_id
    ON meeting_recordings (meeting_id, created_at DESC, id DESC);

CREATE INDEX idx_meeting_recordings_org_id
    ON meeting_recordings (org_id);

CREATE INDEX idx_meeting_recordings_processing_next_at
    ON meeting_recordings (processing_next_at)
    WHERE status = 'processing';

CREATE INDEX idx_meeting_recordings_org_id_blob_id
    ON meeting_recordings (org_id, blob_id)
    WHERE blob_id IS NOT NULL;

-- Storage keys whose recording row disappeared before hashing completed; no FK so deletes never
-- block and rows survive an organization cascade delete.
CREATE TABLE meeting_recording_orphan_keys (
    storage_key text PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_meeting_recording_orphan_keys_storage_key
        CHECK (char_length(storage_key) BETWEEN 1 AND 255)
);

CREATE FUNCTION record_orphan_meeting_recording_key() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    INSERT INTO meeting_recording_orphan_keys (storage_key)
    VALUES (OLD.storage_key)
    ON CONFLICT (storage_key) DO NOTHING;
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_meeting_recordings_orphan_key_on_delete
    AFTER DELETE ON meeting_recordings
    FOR EACH ROW
    WHEN (OLD.status = 'processing')
    EXECUTE FUNCTION record_orphan_meeting_recording_key();
