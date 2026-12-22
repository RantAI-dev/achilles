-- Unread comment notifications by comment: deleting a comment finds the people whose badge must be
-- recounted (org_id, target_id) without scanning every unread row of the organization. Its own
-- migration, so the index build never holds the locks of the comment tables.

SET LOCAL lock_timeout = '5s';

-- Take the table locks the DDL needs up front, in request lock order, so a live transaction cannot
-- deadlock with this migration.
LOCK TABLE organizations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE notifications IN SHARE MODE;

CREATE INDEX idx_notifications_org_id_target_id_unread_doc_comment
    ON notifications (org_id, target_id)
    WHERE read_at IS NULL AND target_type = 'doc_comment';
