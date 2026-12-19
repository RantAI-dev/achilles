-- Empty Trash pages one person's Trash by (trashed_at, id) keyset order, so this partial
-- index matches the owner branch of its filter and order and stays small: only trashed
-- rows are indexed. Without it the generic plan walks the org's whole Trash on
-- idx_workspace_assets_org_trashed_at and filters out everyone else's rows per page; the
-- org index stays, because the Trash list view still orders by it.

-- Take the table locks the DDL needs up front, in request lock order, so a live transaction cannot deadlock with this migration.
LOCK TABLE organizations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE workspace_assets IN ACCESS EXCLUSIVE MODE;

CREATE INDEX idx_workspace_assets_org_owner_trashed_at ON workspace_assets (org_id, owner_id, trashed_at DESC, id DESC) WHERE trashed_at IS NOT NULL;
