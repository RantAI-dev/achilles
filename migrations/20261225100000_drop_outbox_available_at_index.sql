-- no-transaction
-- Nothing reads outbox rows in (available_at, id) order: the claim walks
-- idx_outbox_events_pending_id in id order and a retry only updates available_at, which the new
-- index carries as its second column. Dropping this index stops every pending insert from
-- maintaining a second pending index. CONCURRENTLY drops it without blocking writes and cannot
-- run inside a transaction block, hence no-transaction. To recover from a failed drop, start the
-- server again: sqlx records the migration only after the drop succeeds, so a leftover index is
-- dropped by re-running the migration.
DROP INDEX CONCURRENTLY idx_outbox_events_available_at_id;
