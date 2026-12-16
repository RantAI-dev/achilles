-- CRDT storage for Workspace assets (W4-3a, plan section 3): Yjs updates, zstd snapshots, their
-- payload bytes and the blob pins a snapshot holds. Written before the build (slice TA); the
-- contract is fixed, and the achilles-crdt acceptance tests assert it.

-- Take the table locks the foreign keys need in request lock order (organizations -> workspace
-- assets -> blobs), so concurrent transactions and deletes cannot deadlock against this DDL.
LOCK TABLE organizations, workspace_assets, blobs IN SHARE ROW EXCLUSIVE MODE;

-- Every CRDT table except crdt_updates has its own organizations foreign key with ON DELETE
-- CASCADE. PostgreSQL runs the NO ACTION checks of a cascaded delete at the end of the outer
-- statement. A table reached only
-- through a second table would have its NO ACTION check run before its own rows were removed, and
-- DELETE FROM organizations would fail with 23503. So every table here cascades from the
-- organization itself, at the first level.

-- Snapshot metadata. Created before crdt_heads, which points at it.
CREATE TABLE crdt_snapshots (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    asset_id uuid NOT NULL,
    generation bigint NOT NULL,
    compacted_seq bigint NOT NULL,
    kind text NOT NULL,
    name text NULL,
    size_bytes bigint NOT NULL,
    sha256 bytea NOT NULL,
    compression text NOT NULL,
    storage_backend text NOT NULL DEFAULT 'pg',
    storage_key text NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_crdt_snapshots_org_id_asset_id_id UNIQUE (org_id, asset_id, id),
    CONSTRAINT uq_crdt_snapshots_storage_key UNIQUE (storage_key),
    -- NO ACTION (not deferrable): an asset row cannot be deleted while a snapshot of it exists. A
    -- purge that skipped CrdtPurgeHook fails with 23503 instead of dropping blob pins without
    -- blob.reclaim.
    CONSTRAINT fk_crdt_snapshots_asset
        FOREIGN KEY (org_id, asset_id) REFERENCES workspace_assets (org_id, id) ON DELETE NO ACTION,
    CONSTRAINT ck_crdt_snapshots_kind CHECK (kind IN ('working', 'checkpoint', 'named')),
    CONSTRAINT ck_crdt_snapshots_name_kind CHECK ((kind = 'named') = (name IS NOT NULL)),
    CONSTRAINT ck_crdt_snapshots_name CHECK (
        name IS NULL OR (char_length(name) BETWEEN 1 AND 120 AND name !~ '[[:cntrl:]]')
    ),
    CONSTRAINT ck_crdt_snapshots_size_bytes CHECK (size_bytes > 0),
    CONSTRAINT ck_crdt_snapshots_sha256 CHECK (octet_length(sha256) = 32),
    CONSTRAINT ck_crdt_snapshots_compression CHECK (compression IN ('zstd')),
    CONSTRAINT ck_crdt_snapshots_storage_backend CHECK (storage_backend IN ('pg', 's3')),
    CONSTRAINT ck_crdt_snapshots_storage_key_backend
        CHECK ((storage_backend = 'pg') = (storage_key IS NULL)),
    -- A working snapshot lives in PostgreSQL. Only a checkpoint or a named snapshot may tier to S3.
    CONSTRAINT ck_crdt_snapshots_pg_unless_working
        CHECK (storage_backend = 'pg' OR kind <> 'working'),
    -- The key is derived from the row, so a snapshot cannot point at another org's object.
    CONSTRAINT ck_crdt_snapshots_storage_key CHECK (
        storage_key IS NULL
        OR storage_key = 'crdt-snapshots/' || org_id::text || '/' || id::text || '.zst'
    ),
    CONSTRAINT ck_crdt_snapshots_generation CHECK (generation >= 1),
    CONSTRAINT ck_crdt_snapshots_compacted_seq CHECK (compacted_seq >= 0)
);

CREATE INDEX idx_crdt_snapshots_org_id_asset_id_created_at
    ON crdt_snapshots (org_id, asset_id, created_at DESC, id DESC);

-- A snapshot's content identity never changes once written. Only metadata moves: kind strictly
-- forward (working, checkpoint, named), and the storage key is set once, on the pg -> s3 move. A
-- key is never cleared or replaced, so a key queued as an orphan is never reused.
CREATE FUNCTION crdt_snapshots_guard_update() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF ROW(NEW.id, NEW.org_id, NEW.asset_id, NEW.generation, NEW.compacted_seq, NEW.size_bytes,
           NEW.sha256, NEW.compression, NEW.created_at)
       IS DISTINCT FROM
       ROW(OLD.id, OLD.org_id, OLD.asset_id, OLD.generation, OLD.compacted_seq, OLD.size_bytes,
           OLD.sha256, OLD.compression, OLD.created_at) THEN
        RAISE EXCEPTION 'crdt_snapshots content is immutable' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.storage_key IS NOT NULL AND NEW.storage_key IS DISTINCT FROM OLD.storage_key THEN
        RAISE EXCEPTION 'crdt_snapshots storage key is set once' USING ERRCODE = 'check_violation';
    END IF;
    IF (CASE NEW.kind WHEN 'working' THEN 0 WHEN 'checkpoint' THEN 1 ELSE 2 END)
       < (CASE OLD.kind WHEN 'working' THEN 0 WHEN 'checkpoint' THEN 1 ELSE 2 END) THEN
        RAISE EXCEPTION 'crdt_snapshots kind only moves forward' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_crdt_snapshots_immutable
    BEFORE UPDATE ON crdt_snapshots
    FOR EACH ROW
    EXECUTE FUNCTION crdt_snapshots_guard_update();

-- Object-store keys whose snapshot row was deleted while it held a key. No foreign key, so a delete
-- never blocks and the rows survive an organization cascade. A later worker deletes the objects;
-- until then this table is the only record of them.
CREATE TABLE crdt_snapshot_orphan_keys (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id uuid NOT NULL,
    storage_key text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_crdt_snapshot_orphan_keys_storage_key UNIQUE (storage_key),
    CONSTRAINT ck_crdt_snapshot_orphan_keys_storage_key
        CHECK (char_length(storage_key) BETWEEN 1 AND 512)
);

CREATE FUNCTION crdt_snapshots_queue_orphan_key() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    INSERT INTO crdt_snapshot_orphan_keys (id, org_id, storage_key)
    VALUES (gen_random_uuid(), OLD.org_id, OLD.storage_key)
    ON CONFLICT (storage_key) DO NOTHING;
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_crdt_snapshots_orphan_key_on_delete
    AFTER DELETE ON crdt_snapshots
    FOR EACH ROW
    WHEN (OLD.storage_key IS NOT NULL)
    EXECUTE FUNCTION crdt_snapshots_queue_orphan_key();

-- One head per asset: the last seq, the compaction state and the queue columns the worker polls.
-- Fill factor 80 and a lower vacuum threshold keep the frequent head updates HOT.
CREATE TABLE crdt_heads (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    asset_id uuid NOT NULL,
    generation bigint NOT NULL DEFAULT 1,
    last_seq bigint NOT NULL DEFAULT 0,
    compacted_seq bigint NOT NULL DEFAULT 0,
    current_snapshot_id uuid NULL,
    pending_count integer NOT NULL DEFAULT 0,
    pending_bytes bigint NOT NULL DEFAULT 0,
    pending_since timestamptz NULL,
    dirty_since timestamptz NULL,
    last_update_at timestamptz NULL,
    last_compacted_at timestamptz NULL,
    last_checkpoint_at timestamptz NULL,
    compaction_failures integer NOT NULL DEFAULT 0,
    next_compaction_at timestamptz NULL,
    -- The last compaction skipped a referenced blob that was still pending, so the worker re-pins.
    pins_incomplete boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_crdt_heads_org_id_asset_id UNIQUE (org_id, asset_id),
    CONSTRAINT uq_crdt_heads_asset_id UNIQUE (asset_id),
    -- NO ACTION, as for crdt_snapshots: an asset with a head cannot be deleted without its purge.
    CONSTRAINT fk_crdt_heads_asset
        FOREIGN KEY (org_id, asset_id) REFERENCES workspace_assets (org_id, id) ON DELETE NO ACTION,
    -- NO ACTION (not deferrable): the head pointer cannot be deleted while it points at the
    -- snapshot, and it must point at a snapshot of the same asset. MATCH SIMPLE skips this check
    -- while current_snapshot_id is null, so a head before its first compaction is fine.
    CONSTRAINT fk_crdt_heads_current_snapshot
        FOREIGN KEY (org_id, asset_id, current_snapshot_id)
        REFERENCES crdt_snapshots (org_id, asset_id, id) ON DELETE NO ACTION,
    CONSTRAINT ck_crdt_heads_generation CHECK (generation >= 1),
    CONSTRAINT ck_crdt_heads_compacted_seq CHECK (compacted_seq >= 0 AND compacted_seq <= last_seq),
    CONSTRAINT ck_crdt_heads_pending_count CHECK (pending_count >= 0),
    CONSTRAINT ck_crdt_heads_pending_bytes CHECK (pending_bytes >= 0),
    CONSTRAINT ck_crdt_heads_compaction_failures CHECK (compaction_failures >= 0),
    CONSTRAINT ck_crdt_heads_pending_since
        CHECK ((pending_since IS NULL) = (last_seq = compacted_seq))
) WITH (fillfactor = 80, autovacuum_vacuum_scale_factor = 0.05);

-- Partial indexes: the head pointer lookup, and the worker's two queues. Appends set pending_since
-- and dirty_since with COALESCE, so an indexed value changes only on the first update after a
-- compaction and the other appends stay HOT. last_update_at is not indexed for the same reason.
CREATE INDEX idx_crdt_heads_current_snapshot_id
    ON crdt_heads (current_snapshot_id)
    WHERE current_snapshot_id IS NOT NULL;

CREATE INDEX idx_crdt_heads_pending_since
    ON crdt_heads (pending_since)
    WHERE pending_since IS NOT NULL;

CREATE INDEX idx_crdt_heads_dirty_since
    ON crdt_heads (dirty_since)
    WHERE dirty_since IS NOT NULL;

CREATE INDEX idx_crdt_heads_pins_incomplete
    ON crdt_heads (asset_id)
    WHERE pins_incomplete;

-- Yjs updates, one row each, gap-free per (asset, generation) by seq. Append-only: a compaction
-- deletes the rows it merged, and nothing updates them.
CREATE TABLE crdt_updates (
    id uuid PRIMARY KEY,
    -- No organizations foreign key: the rows cascade from crdt_heads at the second level. That is
    -- safe because nothing references crdt_updates with a NO ACTION key that would run early.
    org_id uuid NOT NULL,
    asset_id uuid NOT NULL,
    generation bigint NOT NULL,
    seq bigint NOT NULL,
    payload bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_crdt_updates_org_id_asset_id_generation_seq
        UNIQUE (org_id, asset_id, generation, seq),
    CONSTRAINT fk_crdt_updates_head
        FOREIGN KEY (org_id, asset_id) REFERENCES crdt_heads (org_id, asset_id) ON DELETE CASCADE,
    CONSTRAINT ck_crdt_updates_seq CHECK (seq >= 1),
    CONSTRAINT ck_crdt_updates_generation CHECK (generation >= 1),
    CONSTRAINT ck_crdt_updates_payload CHECK (octet_length(payload) BETWEEN 1 AND 1048576)
) WITH (
    autovacuum_vacuum_scale_factor = 0.01,
    autovacuum_vacuum_threshold = 2000,
    autovacuum_vacuum_insert_scale_factor = 0.05,
    autovacuum_vacuum_cost_delay = 1
);

-- Refuses an UPDATE of any row of the table: snapshot payloads and updates never change.
CREATE FUNCTION crdt_reject_update() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION '% rows cannot be updated', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER trg_crdt_updates_append_only
    BEFORE UPDATE ON crdt_updates
    FOR EACH ROW
    EXECUTE FUNCTION crdt_reject_update();

-- The bytes of a snapshot (zstd, so pglz would only add work), kept apart from the metadata so
-- the metadata table stays small and scans fast.
CREATE TABLE crdt_snapshot_payloads (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    asset_id uuid NOT NULL,
    snapshot_id uuid NOT NULL,
    payload bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_crdt_snapshot_payloads_snapshot_id UNIQUE (snapshot_id),
    CONSTRAINT fk_crdt_snapshot_payloads_snapshot
        FOREIGN KEY (org_id, asset_id, snapshot_id)
        REFERENCES crdt_snapshots (org_id, asset_id, id) ON DELETE CASCADE
) WITH (
    autovacuum_vacuum_scale_factor = 0.02,
    toast.autovacuum_vacuum_scale_factor = 0.02,
    toast.autovacuum_vacuum_threshold = 100
);

ALTER TABLE crdt_snapshot_payloads ALTER COLUMN payload SET STORAGE EXTERNAL;

CREATE INDEX idx_crdt_snapshot_payloads_org_id ON crdt_snapshot_payloads (org_id);

CREATE TRIGGER trg_crdt_snapshot_payloads_immutable
    BEFORE UPDATE ON crdt_snapshot_payloads
    FOR EACH ROW
    EXECUTE FUNCTION crdt_reject_update();

-- Blobs a snapshot references (embedded images and files). A pinned blob is kept by the foreign key
-- below: blob.reclaim fails with 23503 for it.
CREATE TABLE crdt_snapshot_blob_pins (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    asset_id uuid NOT NULL,
    snapshot_id uuid NOT NULL,
    blob_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_crdt_snapshot_blob_pins_snapshot_id_blob_id UNIQUE (snapshot_id, blob_id),
    CONSTRAINT fk_crdt_snapshot_blob_pins_snapshot
        FOREIGN KEY (org_id, asset_id, snapshot_id)
        REFERENCES crdt_snapshots (org_id, asset_id, id) ON DELETE CASCADE,
    -- NO ACTION (not deferrable), as in meeting_recordings: blob.reclaim relies on 23503 here, and
    -- an organization delete still succeeds because both rows vanish in the same statement.
    CONSTRAINT fk_crdt_snapshot_blob_pins_blob
        FOREIGN KEY (org_id, blob_id) REFERENCES blobs (org_id, id) ON DELETE NO ACTION
);

-- The first index serves the quota query and the blob delete check. The second serves the purge.
CREATE INDEX idx_crdt_snapshot_blob_pins_org_id_blob_id
    ON crdt_snapshot_blob_pins (org_id, blob_id);

CREATE INDEX idx_crdt_snapshot_blob_pins_org_id_asset_id
    ON crdt_snapshot_blob_pins (org_id, asset_id);
