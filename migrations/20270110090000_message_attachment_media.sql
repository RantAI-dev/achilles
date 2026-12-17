-- A voice message's length and waveform, sent by the client and validated by the server (W4-24).
-- Both stay NULL for every other attachment. The waveform holds one byte (0 to 255) per bar.
-- One statement takes the lock once; NOT VALID skips a scan of rows whose new columns are all NULL.
ALTER TABLE message_attachments
    ADD COLUMN duration_ms integer NULL,
    ADD COLUMN waveform bytea NULL,
    ADD CONSTRAINT ck_message_attachments_duration_ms CHECK (
        duration_ms IS NULL OR duration_ms BETWEEN 1 AND 86400000
    ) NOT VALID,
    ADD CONSTRAINT ck_message_attachments_waveform CHECK (
        waveform IS NULL OR octet_length(waveform) BETWEEN 1 AND 256
    ) NOT VALID;
