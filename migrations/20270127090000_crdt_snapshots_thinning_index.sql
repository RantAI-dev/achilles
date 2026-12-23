-- no-transaction
-- The hourly thinning pass reads, per document, the oldest automatic versions that are not the live
-- state any more. This partial index matches that filter and order, so finding them reads no version
-- that is named, live or still a working one.
-- CONCURRENTLY builds it without blocking the compactions, namings and restores that write to
-- crdt_snapshots, and cannot run inside a transaction block, hence no-transaction. No IF NOT EXISTS:
-- a failed build leaves an INVALID index, and the next run must fail loudly instead of skipping it.
-- Recovery: as in 20270118090000_workspace_assets_space_trashed_at_index.sql. Run
-- DROP INDEX CONCURRENTLY idx_crdt_snapshots_thinning first, then `achilles-server migrate`.
CREATE INDEX CONCURRENTLY idx_crdt_snapshots_thinning ON crdt_snapshots (org_id, asset_id, superseded_at, id) WHERE kind = 'checkpoint' AND superseded_at IS NOT NULL;
