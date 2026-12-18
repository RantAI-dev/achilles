-- Empty Trash pages one org's Trash by (trashed_at, id) keyset order, so this partial
-- index matches its filter and order and stays small: only trashed rows are indexed.
-- Without it the generic plan bitmap-scans every trashed row and sorts per page.

-- Take the table locks the DDL needs up front, in request lock order, so a live transaction cannot deadlock with this migration.
LOCK TABLE organizations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE workspace_assets IN ACCESS EXCLUSIVE MODE;

CREATE INDEX idx_workspace_assets_org_trashed_at ON workspace_assets (org_id, trashed_at DESC, id DESC) WHERE trashed_at IS NOT NULL;
