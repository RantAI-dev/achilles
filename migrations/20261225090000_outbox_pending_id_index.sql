-- no-transaction
-- The dispatcher claim reads pending rows in id order, so this partial index matches its order:
-- the claim needs no sort and never scans published rows, however many history rows accumulate.
-- CONCURRENTLY builds it without blocking writes to outbox_events (chat sends keep inserting) and
-- cannot run inside a transaction block, hence no-transaction. No IF NOT EXISTS: a failed build
-- leaves an INVALID index, and the next run must fail loudly instead of skipping it. To recover
-- from a failed build, DROP INDEX CONCURRENTLY idx_outbox_events_pending_id (the invalid one) and
-- start the server again: sqlx records the migration only after the build succeeds, so no
-- migration row is left behind.
CREATE INDEX CONCURRENTLY idx_outbox_events_pending_id ON outbox_events (id, available_at) WHERE status = 'pending';
