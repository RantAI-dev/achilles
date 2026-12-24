-- Checks the rows that were there before 20270211090000. VALIDATE takes a lock that lets reads and
-- writes of recordings go on. One statement, so the table is read once.

-- The timeout of the migration before ended with it. A vacuum or an index build on the table holds
-- the same lock, and the deploy must not wait for one without end: after 5 s nothing is changed, so
-- run `achilles-server migrate` again.
SET LOCAL lock_timeout = '5s';

ALTER TABLE meeting_recordings
    VALIDATE CONSTRAINT ck_meeting_recordings_recorder_backend,
    VALIDATE CONSTRAINT ck_meeting_recordings_status,
    VALIDATE CONSTRAINT ck_meeting_recordings_composing_backend,
    VALIDATE CONSTRAINT ck_meeting_recordings_ended_at,
    VALIDATE CONSTRAINT ck_meeting_recordings_end_reason_status,
    VALIDATE CONSTRAINT ck_meeting_recordings_storage_key;
