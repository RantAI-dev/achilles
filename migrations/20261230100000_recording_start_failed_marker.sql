-- The egress id of the first job, once that job is known to have failed before its recording became
-- active. A start answer or a job for that id must not make the recording active, and a retry claim
-- sets it too.
ALTER TABLE meeting_recordings ADD COLUMN start_failed_egress_id text NULL;
ALTER TABLE meeting_recordings ADD CONSTRAINT ck_meeting_recordings_start_failed_egress_id CHECK (
    start_failed_egress_id IS NULL OR char_length(start_failed_egress_id) BETWEEN 1 AND 128
);
