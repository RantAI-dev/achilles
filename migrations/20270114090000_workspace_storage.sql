-- W4-2c: Drive file versions and the Workspace org storage ledger (docs/ARCHITECTURE.md §4.3).
--
-- Every transaction that touches more than one of these tables takes them in the canonical order
-- workspace_assets -> blob_multipart_uploads -> workspace_org_storage
--   -> workspace_upload_reservations -> blobs -> workspace_blob_refs
-- (crates/achilles-core/src/workspace_hooks.rs). Every writer of workspace_blob_refs,
-- workspace_file_versions or a file asset's trashed_at locks the org's workspace_org_storage row
-- FOR UPDATE before it writes its ledger delta, so the daily reconciliation never races it.

-- Take every table lock the DDL needs up front, in request lock order, so a live transaction cannot deadlock with this migration.
LOCK TABLE organizations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE workspace_assets IN ACCESS EXCLUSIVE MODE;
LOCK TABLE blobs IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE;

-- One row per Drive file version. W4-2c writes version_number = 1 only; W4-2e adds more.
CREATE TABLE workspace_file_versions (
    id uuid PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    asset_id uuid NOT NULL,
    version_number int NOT NULL,
    blob_id uuid NOT NULL,
    thumbnail_blob_id uuid NULL,
    is_pinned boolean NOT NULL DEFAULT false,
    created_by uuid NULL REFERENCES users (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_workspace_file_versions_version_number CHECK (version_number > 0),
    CONSTRAINT ck_workspace_file_versions_thumbnail
        CHECK (thumbnail_blob_id IS NULL OR thumbnail_blob_id <> blob_id),
    CONSTRAINT uq_workspace_file_versions_org_id_asset_id_id UNIQUE (org_id, asset_id, id),
    CONSTRAINT uq_workspace_file_versions_asset_id_version_number UNIQUE (asset_id, version_number),
    CONSTRAINT fk_workspace_file_versions_asset FOREIGN KEY (org_id, asset_id)
        REFERENCES workspace_assets (org_id, id) ON DELETE CASCADE,
    -- NO ACTION (not deferrable), as in crdt_snapshot_blob_pins: blob.reclaim relies on 23503 here,
    -- and an organization delete still succeeds because both rows vanish in the same statement.
    CONSTRAINT fk_workspace_file_versions_blob FOREIGN KEY (org_id, blob_id)
        REFERENCES blobs (org_id, id) ON DELETE NO ACTION,
    CONSTRAINT fk_workspace_file_versions_thumbnail_blob FOREIGN KEY (org_id, thumbnail_blob_id)
        REFERENCES blobs (org_id, id) ON DELETE NO ACTION
);
CREATE INDEX idx_workspace_file_versions_org_id_blob_id
    ON workspace_file_versions (org_id, blob_id);
CREATE INDEX idx_workspace_file_versions_org_id_thumbnail_blob_id
    ON workspace_file_versions (org_id, thumbnail_blob_id)
    WHERE thumbnail_blob_id IS NOT NULL;

-- NULL for every non-file asset and for a file asset between its insert and its first version.
ALTER TABLE workspace_assets ADD COLUMN current_file_version_id uuid NULL;
ALTER TABLE workspace_assets ADD CONSTRAINT fk_workspace_assets_current_file_version
    FOREIGN KEY (org_id, id, current_file_version_id)
    REFERENCES workspace_file_versions (org_id, asset_id, id) ON DELETE NO ACTION;

-- The org's Workspace bytes. Rows are created on first use with
-- INSERT ... ON CONFLICT (org_id) DO NOTHING, then locked FOR UPDATE for one short transaction,
-- never across S3 I/O.
CREATE TABLE workspace_org_storage (
    org_id uuid PRIMARY KEY REFERENCES organizations (id) ON DELETE CASCADE,
    active_blob_bytes bigint NOT NULL DEFAULT 0,
    trashed_blob_bytes bigint NOT NULL DEFAULT 0,
    reserved_bytes bigint NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_workspace_org_storage_active_blob_bytes CHECK (active_blob_bytes >= 0),
    CONSTRAINT ck_workspace_org_storage_trashed_blob_bytes CHECK (trashed_blob_bytes >= 0),
    CONSTRAINT ck_workspace_org_storage_reserved_bytes CHECK (reserved_bytes >= 0)
);

-- How many live and trashed file versions reference each blob. A blob with live_ref_count > 0
-- counts only in active_blob_bytes; live 0 and trashed > 0 only in trashed_blob_bytes; a row that
-- would reach 0 + 0 is deleted instead and its blob gets blob.reclaim.
CREATE TABLE workspace_blob_refs (
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    blob_id uuid NOT NULL,
    size_bytes bigint NOT NULL,
    live_ref_count int NOT NULL,
    trashed_ref_count int NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_workspace_blob_refs PRIMARY KEY (org_id, blob_id),
    CONSTRAINT ck_workspace_blob_refs_counts CHECK (
        live_ref_count >= 0 AND trashed_ref_count >= 0
        AND live_ref_count + trashed_ref_count > 0
    ),
    CONSTRAINT ck_workspace_blob_refs_size_bytes CHECK (size_bytes > 0),
    CONSTRAINT fk_workspace_blob_refs_blob FOREIGN KEY (org_id, blob_id)
        REFERENCES blobs (org_id, id) ON DELETE NO ACTION
);

-- Workspace uploads not yet attached. Chat and Room uploads never get a row here.
CREATE TABLE workspace_upload_reservations (
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    blob_id uuid NOT NULL,
    size_bytes bigint NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_workspace_upload_reservations PRIMARY KEY (org_id, blob_id),
    CONSTRAINT ck_workspace_upload_reservations_size_bytes CHECK (size_bytes > 0),
    -- CASCADE is a backstop only: every blob delete path calls BlobQuotaGuard::release first, so
    -- reserved_bytes is lowered in the same transaction.
    CONSTRAINT fk_workspace_upload_reservations_blob FOREIGN KEY (org_id, blob_id)
        REFERENCES blobs (org_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_workspace_upload_reservations_org_id_expires_at
    ON workspace_upload_reservations (org_id, expires_at);
