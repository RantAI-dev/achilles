-- no-transaction
-- The hourly thinning pass reads each file's unpinned superseded versions ordered by version_number.
-- This partial index matches that filter and order so pinned and current versions are skipped.
-- CONCURRENTLY builds it without blocking writes to workspace_file_versions and cannot run inside a
-- transaction block, hence no-transaction. No IF NOT EXISTS: a failed build leaves an INVALID index,
-- and the next run must fail loudly instead of skipping it.
-- Recovery: as in 20270118090000_workspace_assets_space_trashed_at_index.sql. Run DROP INDEX
-- CONCURRENTLY idx_workspace_file_versions_org_id_asset_id_version_number first, then
-- `achilles-server migrate`.
CREATE INDEX CONCURRENTLY idx_workspace_file_versions_org_id_asset_id_version_number
    ON workspace_file_versions (org_id, asset_id, version_number)
    WHERE NOT is_pinned AND superseded_at IS NOT NULL;
