-- Document version history, the columns: who named a version, when a kept snapshot stopped being the
-- live one, and when the worker next checks it for a blob it does not pin yet. The trigger that keeps
-- them is a migration of its own: adding the columns locks crdt_snapshots against every reader and
-- writer, and holding that while waiting for crdt_heads would deadlock with a purge.

-- Take the table locks the DDL needs up front.
LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE crdt_snapshots IN ACCESS EXCLUSIVE MODE;

ALTER TABLE crdt_snapshots
    ADD COLUMN named_by uuid NULL REFERENCES users (id) ON DELETE SET NULL,
    -- When a kept snapshot (checkpoint or named) stopped being the head's. NULL while it is the head's,
    -- and always NULL for a working one. Retention counts from here, not from created_at: the state of
    -- a document idle for months must survive the first edit after the pause.
    ADD COLUMN superseded_at timestamptz NULL,
    -- Set while a superseded snapshot may name a blob it does not pin: when the worker checks it next.
    -- While a snapshot is the head's, crdt_heads.pins_incomplete speaks for it and this is NULL.
    ADD COLUMN repin_at timestamptz NULL;

CREATE INDEX idx_crdt_snapshots_named_by
    ON crdt_snapshots (named_by)
    WHERE named_by IS NOT NULL;

CREATE INDEX idx_crdt_snapshots_repin_at
    ON crdt_snapshots (repin_at)
    WHERE repin_at IS NOT NULL;
