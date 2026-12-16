-- A recording whose Egress job fails before the recording became active gets one new start. The
-- retry's start time is stored here; null means the first start is the only one. A retry that
-- fails too ends the recording with `start_failed`.
ALTER TABLE meeting_recordings ADD COLUMN start_retry_started_at timestamptz NULL;

ALTER TABLE meeting_recordings DROP CONSTRAINT ck_meeting_recordings_end_reason;
ALTER TABLE meeting_recordings ADD CONSTRAINT ck_meeting_recordings_end_reason CHECK (
    end_reason IS NULL OR end_reason IN (
        'host_stopped',
        'meeting_ended',
        'max_duration',
        'max_size',
        'egress_interrupted',
        'egress_lost',
        'start_timeout',
        'start_failed',
        'processing_failed'
    )
);
