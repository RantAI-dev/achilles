-- What a person answered when told that the meeting is being recorded. One row per answer: a row
-- is appended and never updated, and the highest revision of a connection is its newest answer.

-- Lock the table in short tries, so requests do not queue up behind one long wait. Each try waits
-- 200 ms. After about 5 s it stops with a lock timeout: the migration transaction rolls back,
-- nothing is changed and no row is written to _sqlx_migrations, so run `achilles-server migrate`
-- again once the blocking transaction finishes. SET LOCAL ends with the migration.
--
-- The lock is the one the foreign key below needs. Requests lock organizations, then meetings,
-- then meeting_recordings. This migration takes only the last of the three, so it cannot close a
-- lock cycle with a request.
SET LOCAL lock_timeout = '200ms';

DO $$
DECLARE
    give_up_at timestamptz := clock_timestamp() + interval '5 seconds';
BEGIN
    LOOP
        -- A block with an EXCEPTION clause is a subtransaction: its rollback releases its locks.
        BEGIN
            LOCK TABLE meeting_recordings IN SHARE ROW EXCLUSIVE MODE;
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

CREATE TABLE meeting_recording_consents (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL,
    recording_id uuid NOT NULL REFERENCES meeting_recordings (id) ON DELETE CASCADE,
    -- The id of the person's `meeting_participants` row. No foreign key on purpose: that row goes
    -- when somebody is taken off the roster, and the answer has to stay as long as the recording.
    participant_id uuid NOT NULL,
    -- The session id the media server gave this connection, as the browser reports it.
    connection_id text NOT NULL,
    -- Counted by the browser for each connection.
    revision integer NOT NULL,
    decision text NOT NULL,
    -- `host_start` is the answer the start of the recording stores for the host.
    source text NOT NULL,
    decided_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_meeting_recording_consents_connection_revision
        UNIQUE (recording_id, participant_id, connection_id, revision),
    CONSTRAINT ck_meeting_recording_consents_connection_id
        CHECK (connection_id ~ '^[A-Za-z0-9_-]{1,128}$'),
    CONSTRAINT ck_meeting_recording_consents_revision CHECK (revision >= 1),
    CONSTRAINT ck_meeting_recording_consents_decision CHECK (decision IN ('stay', 'withdraw')),
    CONSTRAINT ck_meeting_recording_consents_source CHECK (source IN ('prompt', 'host_start'))
);

CREATE INDEX idx_meeting_recording_consents_recording_id
    ON meeting_recording_consents (recording_id);
