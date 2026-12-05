-- W2-14: notification fixes (docs/notifications.md).

-- The transaction that last bumped a grouped row (moved its occurred_at). A page cursor carries the
-- snapshot xmin of the page that issued it; a later page returns rows bumped at or after that xmin
-- that now sit above the cursor, so paging never skips a row that moved. NULL until the first bump:
-- new rows above the cursor arrive through the live frame, as before.
ALTER TABLE notifications ADD COLUMN bump_xid xid8 NULL;

-- The `once` check of a draft looks for any row of the group, read or unread.
CREATE INDEX idx_notifications_group_key
    ON notifications (org_id, recipient_id, source, kind, group_key)
    WHERE group_key IS NOT NULL;

-- The consumer prunes failures it gave up on (attempts = 10) once they are 7 days old.
CREATE INDEX idx_notification_ingest_failures_dead
    ON notification_ingest_failures (updated_at)
    WHERE attempts = 10;
