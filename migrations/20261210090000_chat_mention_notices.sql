-- W2-15: the sender's group hints are stored with the message, so an idempotent replay returns
-- the first response's `groupMentionNotices`. Additive: existing rows get an empty array.
-- Only the sender reads it; the hints never leave the send response and its replay.
-- The send path is the only writer and always stores a JSON array, so there is no CHECK
-- constraint: one would need ACCESS EXCLUSIVE to validate in the same transaction as the ADD.

ALTER TABLE messages
    ADD COLUMN mention_group_notices jsonb NOT NULL DEFAULT '[]'::jsonb;
