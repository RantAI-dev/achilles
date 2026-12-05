-- W2-15: the sender's group hints are stored with the message, so an idempotent replay returns
-- the first response's `groupMentionNotices`. Additive: existing rows get an empty array.
-- Only the sender reads it; the hints never leave the send response and its replay.

ALTER TABLE messages
    ADD COLUMN mention_group_notices jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE messages
    ADD CONSTRAINT ck_messages_mention_group_notices
        CHECK (jsonb_typeof(mention_group_notices) = 'array') NOT VALID;

ALTER TABLE messages VALIDATE CONSTRAINT ck_messages_mention_group_notices;
