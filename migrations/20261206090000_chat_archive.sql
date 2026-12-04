-- W2-10: archive a group chat. An archived channel is read-only until it is unarchived.
-- archived_at set with archived_by NULL means the system archived it, when its last member left.
-- "Orphaned" is not stored: it is computed from the roster (no eligible member), so it follows
-- deactivation and reactivation without a write here.

ALTER TABLE conversations
    ADD COLUMN archived_at timestamptz NULL,
    ADD COLUMN archived_by uuid NULL REFERENCES users (id),
    ADD CONSTRAINT ck_conversations_archived_by_needs_at CHECK (archived_at IS NOT NULL OR archived_by IS NULL),
    ADD CONSTRAINT ck_conversations_archived_channel_only CHECK (archived_at IS NULL OR kind = 'channel');

-- The admin list of archived groups (W2-11), newest first.
CREATE INDEX idx_conversations_org_id_archived_at_id
    ON conversations (org_id, archived_at DESC, id DESC) WHERE archived_at IS NOT NULL;
