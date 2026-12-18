-- The hourly workspace.purge_trash job pages due Trash by (purge_at, id) across all
-- organizations, so this partial index matches its filter and order and stays small: only
-- trashed rows are indexed.

-- Take the table locks the DDL needs up front, in request lock order, so a live transaction cannot deadlock with this migration.
LOCK TABLE organizations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE workspace_assets IN ACCESS EXCLUSIVE MODE;

CREATE INDEX idx_workspace_assets_purge_at ON workspace_assets (purge_at, id) WHERE trashed_at IS NOT NULL;
