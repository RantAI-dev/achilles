-- no-transaction
-- The clean-up of unfinished uploads reads pending blobs by expires_at every few minutes. The
-- partial index holds only pending rows, so it stays small beside the ready ones.
-- CONCURRENTLY builds it without blocking writes to blobs and cannot run inside a transaction
-- block, hence no-transaction. No IF NOT EXISTS: a failed build leaves an INVALID index, and
-- the next run must fail loudly instead of skipping it.
-- Recovery: as in 20270118090000_workspace_assets_space_trashed_at_index.sql. Run DROP INDEX
-- CONCURRENTLY idx_blobs_expires_at first, then `achilles-server migrate`.
CREATE INDEX CONCURRENTLY idx_blobs_expires_at ON blobs (expires_at) WHERE status = 'pending';
