-- W2-26: the notification consumer no longer waits for the oldest open transaction in the cluster.
-- Its cursor may pass a transaction that is still open; the xid is kept here until that transaction
-- ends, and then the consumer reads whatever rows it wrote. One row per passed open transaction, so
-- the table holds about as many rows as there are open transactions at once.
CREATE TABLE outbox_consumer_pending_xids (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    consumer_id uuid NOT NULL REFERENCES outbox_consumers (id) ON DELETE CASCADE,
    tx_id xid8 NOT NULL,
    -- The last row read from this transaction, when it wrote more rows than one batch.
    last_id uuid NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_outbox_consumer_pending_xids_consumer_id_tx_id UNIQUE (consumer_id, tx_id)
);

-- A transaction that has written an outbox row holds this shared advisory lock until it ends, so the
-- consumer can tell an open outbox writer (whose later rows must wait for it) from an unrelated open
-- transaction (which must not hold anything back). The key (1313821766, 0) is fixed: the consumer
-- reads it from pg_locks (crates/achilles-notify/src/pending.rs). Shared locks never block each other.
CREATE FUNCTION outbox_events_writer_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_advisory_xact_lock_shared(1313821766, 0);
    RETURN NEW;
END;
$$;

-- FOR EACH ROW, so an INSERT or COPY that writes no row takes no lock and holds nothing back.
CREATE TRIGGER trg_outbox_events_writer_lock
    BEFORE INSERT ON outbox_events
    FOR EACH ROW EXECUTE FUNCTION outbox_events_writer_lock();

-- The old gate kept every cursor below pg_snapshot_xmin, so no open transaction is below a cursor and
-- this inserts nothing in practice. It states the table's rule for the rows that exist today.
INSERT INTO outbox_consumer_pending_xids (consumer_id, tx_id)
SELECT c.id, x.x
FROM outbox_consumers c
CROSS JOIN pg_snapshot_xip(pg_current_snapshot()) AS x (x)
WHERE x.x < c.last_tx_id
ON CONFLICT DO NOTHING;
