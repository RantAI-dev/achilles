-- Images in a Doc or Slide: the blobs registered on an asset. A document names an image as
-- /v1/blobs/<id>; only a registered one is handed out to the people who can view the asset.

-- Fail fast instead of queueing every asset write behind a long transaction. SET LOCAL ends with
-- the migration.
SET LOCAL lock_timeout = '5s';

-- Take the table locks the DDL needs up front, in request lock order, so a live transaction cannot
-- deadlock with this migration.
LOCK TABLE organizations, users, workspace_assets, blobs IN SHARE ROW EXCLUSIVE MODE;

-- A registration is permission to fetch, not a use of the bytes: blob.reclaim deletes the
-- registrations itself, just before it deletes a blob that nothing uses.
CREATE TABLE workspace_asset_images (
    org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    asset_id uuid NOT NULL,
    blob_id uuid NOT NULL,
    width int NOT NULL,
    height int NOT NULL,
    added_by uuid NULL REFERENCES users (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_workspace_asset_images PRIMARY KEY (org_id, asset_id, blob_id),
    CONSTRAINT ck_workspace_asset_images_width CHECK (width BETWEEN 1 AND 16384),
    CONSTRAINT ck_workspace_asset_images_height CHECK (height BETWEEN 1 AND 16384),
    CONSTRAINT fk_workspace_asset_images_asset FOREIGN KEY (org_id, asset_id)
        REFERENCES workspace_assets (org_id, id) ON DELETE CASCADE,
    -- NO ACTION (not deferrable), as blob.reclaim asks of every key to blobs: any other use of the
    -- blob raises 23503 and keeps it, and an organization delete still succeeds because both rows
    -- vanish in the same statement.
    CONSTRAINT fk_workspace_asset_images_blob FOREIGN KEY (org_id, blob_id)
        REFERENCES blobs (org_id, id) ON DELETE NO ACTION
);

CREATE INDEX idx_workspace_asset_images_org_id_blob_id
    ON workspace_asset_images (org_id, blob_id);
