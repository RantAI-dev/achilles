-- Storage keys no row owns any more, waiting to be deleted from S3 with retry
-- (docs/ARCHITECTURE.md §4.3). The drain job claims a row by moving next_attempt_at forward,
-- and removes it once the object is gone.
--
-- No org_id column and no foreign key to organizations: the keys of a deleted organization are
-- exactly the ones that still have to be deleted, so a cascade would leak its objects.
CREATE TABLE blob_orphan_keys (
    storage_key text PRIMARY KEY,
    -- Set for a multipart upload that has to be aborted before the object is deleted.
    upload_id text NULL,
    attempts int NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- The drain takes the oldest due key first.
CREATE INDEX idx_blob_orphan_keys_next_attempt_at ON blob_orphan_keys (next_attempt_at);
