-- W2-11: dissolve a group chat. Dissolving removes every roster row and hides the channel; its
-- messages stay as they are, so this flag is the soft delete and a restore brings them back as they
-- were. A dissolved channel is always archived too, so every writer that checks the archive still
-- refuses content. W6-3's purge keys on dissolved_at.

ALTER TABLE conversations
    ADD COLUMN dissolved_at timestamptz NULL,
    ADD COLUMN dissolved_by uuid NULL REFERENCES users (id),
    ADD CONSTRAINT ck_conversations_dissolved_pair CHECK ((dissolved_at IS NULL) = (dissolved_by IS NULL)),
    ADD CONSTRAINT ck_conversations_dissolved_channel_only CHECK (dissolved_at IS NULL OR kind = 'channel'),
    ADD CONSTRAINT ck_conversations_dissolved_is_archived CHECK (dissolved_at IS NULL OR archived_at IS NOT NULL);

-- The admin list of dissolved groups, newest first.
CREATE INDEX idx_conversations_org_id_dissolved_at_id
    ON conversations (org_id, dissolved_at DESC, id DESC) WHERE dissolved_at IS NOT NULL;

-- The admin list of orphaned groups walks the live channels of one org, newest first.
CREATE INDEX idx_conversations_org_id_created_at_id_live_channels
    ON conversations (org_id, created_at DESC, id DESC) WHERE kind = 'channel' AND dissolved_at IS NULL;
