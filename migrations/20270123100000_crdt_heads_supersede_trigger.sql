-- Document version history, the bookkeeping: the head's pointer keeps superseded_at and repin_at.

-- Deleting an organization cascades to crdt_snapshots before crdt_heads, the reverse of this
-- migration, so it waits here. Every other writer that touches a snapshot the backfill updates writes
-- crdt_heads first.
LOCK TABLE organizations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE crdt_heads IN SHARE ROW EXCLUSIVE MODE;

-- The head's pointer moved: the snapshot it left is superseded and takes over the head's pin flag, and
-- the one it points at now is not superseded. A trigger, because the old server still compacts while
-- this migration is live, and because every later writer of the pointer owes the same two updates.
CREATE FUNCTION crdt_heads_supersede_snapshot() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    UPDATE crdt_snapshots
    SET superseded_at = now(),
        repin_at = CASE WHEN OLD.pins_incomplete THEN now() + interval '1 minute' END,
        updated_at = now()
    WHERE org_id = OLD.org_id AND asset_id = OLD.asset_id AND id = OLD.current_snapshot_id
        AND kind <> 'working';
    UPDATE crdt_snapshots
    SET superseded_at = NULL, repin_at = NULL, updated_at = now()
    WHERE org_id = NEW.org_id AND asset_id = NEW.asset_id AND id = NEW.current_snapshot_id
        AND superseded_at IS NOT NULL;
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_crdt_heads_supersede_snapshot
    AFTER UPDATE OF current_snapshot_id ON crdt_heads
    FOR EACH ROW
    WHEN (OLD.current_snapshot_id IS DISTINCT FROM NEW.current_snapshot_id)
    EXECUTE FUNCTION crdt_heads_supersede_snapshot();

-- Versions that were superseded before this migration: their age starts now, and the worker checks the
-- pins of each once, because a compaction used to drop the flag.
UPDATE crdt_snapshots s
SET superseded_at = now(), repin_at = now(), updated_at = now()
WHERE s.kind <> 'working'
    AND NOT EXISTS (
        SELECT 1 FROM crdt_heads h
        WHERE h.org_id = s.org_id AND h.asset_id = s.asset_id AND h.current_snapshot_id = s.id
    );
