-- no-transaction
-- The clean-up of unfinished uploads pages through pending blobs in (expires_at, id) order every
-- few minutes. The partial index holds only pending rows, so it stays small beside the ready ones.
-- CONCURRENTLY builds it without blocking writes to blobs and cannot run inside a transaction
-- block, hence no-transaction. No IF NOT EXISTS: a failed build leaves an INVALID index, and
-- the next run must fail loudly instead of skipping it.
-- Recovery: as in 20270118090000_workspace_assets_space_trashed_at_index.sql. Run DROP INDEX
-- CONCURRENTLY idx_blobs_expires_at_id first, then `achilles-server migrate`.
CREATE INDEX CONCURRENTLY idx_blobs_expires_at_id ON blobs (expires_at, id) WHERE status = 'pending';
