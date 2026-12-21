-- Live share links by creator: the revocation handler finds the openers of one candidate
-- creator's links (org_id, created_by) without scanning every live link of the org. The
-- partial predicate matches its live-only filter; expired rows are few and the planner can
-- still use the index with a recheck.

-- Take the table locks the DDL needs up front, in request lock order, so a live transaction cannot deadlock with this migration.
LOCK TABLE organizations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE workspace_share_links IN ACCESS EXCLUSIVE MODE;

CREATE INDEX idx_workspace_share_links_live_creator
    ON workspace_share_links (org_id, created_by)
    WHERE revoked_at IS NULL;
