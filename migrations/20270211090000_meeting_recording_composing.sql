-- A second recorder for meeting recordings. A recording names its recorder in `recorder_backend`.
-- A `rust` recording writes a raw log first and is put together afterwards: between the end of the
-- capture and the finished file it is `composing`. Nothing starts a `rust` recording yet, so every
-- row stays `egress` and none of the new tables gets a row.

-- Lock the table in short tries, so requests do not queue up behind one long wait. Each try waits
-- 200 ms. After about 5 s it stops with a lock timeout: the migration transaction rolls back,
-- nothing is changed and no row is written to _sqlx_migrations, so run `achilles-server migrate`
-- again once the blocking transaction finishes. SET LOCAL ends with the migration.
--
-- Requests lock organizations, then meetings, then meeting_recordings. This migration takes only
-- the last of the three, so it cannot close a lock cycle with a request. The new tables hang off
-- meeting_recordings alone and come after it in that order.
SET LOCAL lock_timeout = '200ms';

DO $$
DECLARE
    give_up_at timestamptz := clock_timestamp() + interval '5 seconds';
BEGIN
    LOOP
        -- A block with an EXCEPTION clause is a subtransaction: its rollback releases its locks.
        BEGIN
            LOCK TABLE meeting_recordings IN ACCESS EXCLUSIVE MODE;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF clock_timestamp() >= give_up_at THEN
                RAISE EXCEPTION USING ERRCODE = 'lock_not_available',
                    MESSAGE = 'lock timeout: meeting_recordings stayed busy, nothing was changed, run the migration again';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END;
$$;

-- NOT VALID keeps the table lock short: no row is read here. The next migration validates them.
-- A constant default is stored in the catalog, so the new column rewrites no row either.
ALTER TABLE meeting_recordings
    ADD COLUMN recorder_backend text NOT NULL DEFAULT 'egress',
    -- Raised when a recorder had to leave people or their pictures out of the file. Never lowered.
    ADD COLUMN missing_people boolean NOT NULL DEFAULT false,
    ADD COLUMN missing_pictures boolean NOT NULL DEFAULT false,
    DROP CONSTRAINT ck_meeting_recordings_status,
    DROP CONSTRAINT ck_meeting_recordings_ended_at,
    DROP CONSTRAINT ck_meeting_recordings_end_reason_status,
    DROP CONSTRAINT ck_meeting_recordings_storage_key,
    ADD CONSTRAINT ck_meeting_recordings_recorder_backend
        CHECK (recorder_backend IN ('egress', 'rust')) NOT VALID,
    ADD CONSTRAINT ck_meeting_recordings_status CHECK (
        status IN ('starting', 'recording', 'stopping', 'composing', 'processing', 'ready', 'failed')
    ) NOT VALID,
    -- Only a `rust` recording is put together from a log.
    ADD CONSTRAINT ck_meeting_recordings_composing_backend
        CHECK (status <> 'composing' OR recorder_backend = 'rust') NOT VALID,
    -- `ended_at` of a `composing` row is the end of the capture.
    ADD CONSTRAINT ck_meeting_recordings_ended_at CHECK (
        (status IN ('composing', 'processing', 'ready', 'failed')) = (ended_at IS NOT NULL)
    ) NOT VALID,
    ADD CONSTRAINT ck_meeting_recordings_end_reason_status CHECK (
        (status IN ('stopping', 'composing', 'processing', 'ready', 'failed'))
            = (end_reason IS NOT NULL)
    ) NOT VALID,
    -- The key is derived from the row. A `rust` recording may also hold the key of one compose
    -- run: the same name with `.f` and that run's fence number, ten digits, before `.mp4`.
    ADD CONSTRAINT ck_meeting_recordings_storage_key CHECK (
        storage_key = ('egress/' || org_id::text || '/' || id::text || '.mp4')
        OR (
            recorder_backend = 'rust'
            AND storage_key ~ ('^egress/' || org_id::text || '/' || id::text || '\.f[0-9]{10}\.mp4$')
        )
    ) NOT VALID;

-- The work of a `rust` recording: one `capture` job while it records, one `compose` job afterwards.
-- A worker claims a job for a lease and gets its fence number. Every later write of that worker
-- names the number, so a worker that was replaced can change nothing.
CREATE TABLE meeting_recording_jobs (
    recording_id uuid NOT NULL REFERENCES meeting_recordings (id) ON DELETE CASCADE,
    kind text NOT NULL,
    org_id uuid NOT NULL,
    status text NOT NULL,
    -- Grows by one with every claim, and when a job is closed for its worker.
    fence bigint NOT NULL DEFAULT 0,
    owner text NULL,
    lease_until timestamptz NULL,
    -- Capture: when the recorder was first seen in the room.
    joined_at timestamptz NULL,
    -- Capture: grows with every withdrawn consent.
    consent_seq bigint NOT NULL DEFAULT 0,
    consent_view_seq bigint NOT NULL DEFAULT 0,
    attempts integer NOT NULL DEFAULT 0,
    -- Compose: the runs that went all the way and gave no usable file. The wait before the next
    -- such run grows with this number alone, not with every claim.
    full_tries integer NOT NULL DEFAULT 0,
    next_at timestamptz NOT NULL DEFAULT now(),
    -- Compose: the end of the capture plus 72 hours. The raw log is not kept longer.
    deadline_at timestamptz NULL,
    -- Compose: set by the first failed run and never cleared.
    first_failed_at timestamptz NULL,
    -- A fixed code, never free text.
    last_error text NULL,
    progress_ms bigint NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_meeting_recording_jobs PRIMARY KEY (recording_id, kind),
    CONSTRAINT ck_meeting_recording_jobs_kind CHECK (kind IN ('capture', 'compose')),
    CONSTRAINT ck_meeting_recording_jobs_status
        CHECK (status IN ('queued', 'running', 'done', 'failed')),
    CONSTRAINT ck_meeting_recording_jobs_fence CHECK (fence >= 0),
    CONSTRAINT ck_meeting_recording_jobs_owner
        CHECK (owner IS NULL OR char_length(owner) BETWEEN 1 AND 128),
    CONSTRAINT ck_meeting_recording_jobs_running
        CHECK ((status = 'running') = (owner IS NOT NULL AND lease_until IS NOT NULL)),
    CONSTRAINT ck_meeting_recording_jobs_consent_seq CHECK (consent_seq >= 0),
    CONSTRAINT ck_meeting_recording_jobs_attempts CHECK (attempts >= 0),
    CONSTRAINT ck_meeting_recording_jobs_full_tries CHECK (full_tries >= 0),
    CONSTRAINT ck_meeting_recording_jobs_last_error
        CHECK (last_error IS NULL OR char_length(last_error) BETWEEN 1 AND 64),
    CONSTRAINT ck_meeting_recording_jobs_progress_ms CHECK (progress_ms IS NULL OR progress_ms >= 0)
);

-- One compose runs at a time on the whole installation.
CREATE UNIQUE INDEX uq_meeting_recording_jobs_running_compose
    ON meeting_recording_jobs ((1))
    WHERE kind = 'compose' AND status = 'running';

CREATE INDEX idx_meeting_recording_jobs_claim
    ON meeting_recording_jobs (kind, next_at)
    WHERE status IN ('queued', 'running');

-- One row per stored object of the raw log. An object counts only when its row exists. The reading
-- order is (fence, seq). `sha256` is over the stored bytes.
CREATE TABLE meeting_recording_log_objects (
    recording_id uuid NOT NULL REFERENCES meeting_recordings (id) ON DELETE CASCADE,
    org_id uuid NOT NULL,
    fence bigint NOT NULL,
    seq integer NOT NULL,
    first_us bigint NOT NULL,
    last_us bigint NOT NULL,
    bytes bigint NOT NULL,
    sha256 bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_meeting_recording_log_objects PRIMARY KEY (recording_id, fence, seq),
    -- The object name holds the fence in ten digits and the sequence number in six.
    CONSTRAINT ck_meeting_recording_log_objects_fence CHECK (fence BETWEEN 0 AND 9999999999),
    CONSTRAINT ck_meeting_recording_log_objects_seq CHECK (seq BETWEEN 0 AND 999999),
    CONSTRAINT ck_meeting_recording_log_objects_times CHECK (first_us >= 0 AND last_us >= first_us),
    -- At most 64 MiB.
    CONSTRAINT ck_meeting_recording_log_objects_bytes CHECK (bytes BETWEEN 1 AND 67108864),
    CONSTRAINT ck_meeting_recording_log_objects_sha256 CHECK (octet_length(sha256) = 32)
);

-- What PostgreSQL holds of the key of a raw log: a salt and the id of the master key. The key
-- itself is derived from them and from a secret in the server's environment. Deleting this row
-- deletes the key.
CREATE TABLE meeting_recording_log_keys (
    recording_id uuid PRIMARY KEY REFERENCES meeting_recordings (id) ON DELETE CASCADE,
    org_id uuid NOT NULL,
    key_salt bytea NOT NULL,
    master_key_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_meeting_recording_log_keys_key_salt CHECK (octet_length(key_salt) = 32),
    CONSTRAINT ck_meeting_recording_log_keys_master_key_id CHECK (master_key_id ~ '^[0-9a-f]{8}$')
);

-- Objects of a recording that are still to be removed. No foreign key, so a delete never blocks and
-- the rows outlive the recording, its meeting and its organization. A row always means the same:
-- remove every object of this recording id that no row and no blob owns. Each write raises
-- `version` and sets `armed_at`, so a pass can tell that the row was written again after it began.
CREATE TABLE meeting_recording_purges (
    recording_id uuid PRIMARY KEY,
    org_id uuid NOT NULL,
    next_at timestamptz NOT NULL DEFAULT now(),
    passes integer NOT NULL DEFAULT 0,
    empty_passes integer NOT NULL DEFAULT 0,
    version bigint NOT NULL DEFAULT 1,
    armed_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_meeting_recording_purges_passes CHECK (passes >= 0),
    CONSTRAINT ck_meeting_recording_purges_empty_passes CHECK (empty_passes >= 0)
);

-- Nothing in the product deletes a meeting or an organization: both go through ON DELETE CASCADE,
-- in any status. So the triggers below do the work, for each row and from the old row alone.

-- A `composing` row holds a storage key as a `processing` row does.
DROP TRIGGER trg_meeting_recordings_orphan_key_on_delete ON meeting_recordings;

CREATE TRIGGER trg_meeting_recordings_orphan_key_on_delete
    AFTER DELETE ON meeting_recordings
    FOR EACH ROW
    WHEN (OLD.status IN ('processing', 'composing'))
    EXECUTE FUNCTION record_orphan_meeting_recording_key();

-- A deleted `rust` recording leaves its objects to the purge. A purge row that is already there
-- starts again with a higher version, because no pass has looked since this delete. The same
-- statement is in `write_purge_row` of the meetings crate: change both together.
CREATE FUNCTION record_meeting_recording_purge() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    INSERT INTO meeting_recording_purges (recording_id, org_id)
    VALUES (OLD.id, OLD.org_id)
    ON CONFLICT (recording_id) DO UPDATE
        SET next_at = now(),
            passes = 0,
            empty_passes = 0,
            armed_at = now(),
            version = meeting_recording_purges.version + 1,
            updated_at = now();
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_meeting_recordings_purge_on_delete
    AFTER DELETE ON meeting_recordings
    FOR EACH ROW
    WHEN (OLD.recorder_backend = 'rust')
    EXECUTE FUNCTION record_meeting_recording_purge();
